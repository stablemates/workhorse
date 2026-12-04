package workhorse

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	notificationReconnectInitial = 100 * time.Millisecond
	notificationReconnectMaximum = 5 * time.Second
	notificationCleanupTimeout   = time.Second
	listenerStartupGrace         = 5 * time.Second
)

func taskNotificationMatches(payload string, queues []string) bool {
	if payload == taskNotificationWildcard {
		return true
	}
	for _, queue := range queues {
		if payload == queue {
			return true
		}
	}
	return false
}

func wakeWorker(wake chan<- struct{}) {
	select {
	case wake <- struct{}{}:
	default:
	}
}

// taskNotificationSubscription is one worker's share of its pool's notification listener.
type taskNotificationSubscription struct {
	hub         *taskNotificationHub
	queues      []string
	logger      *slog.Logger
	wake        chan<- struct{}
	onListening func(bool)
	closed      sync.Once
}

// taskNotificationHub holds the one listener connection that every worker on a pool shares. It
// fans each notification out to the subscribers whose queues it names.
type taskNotificationHub struct {
	pool        *pgxpool.Pool
	subscribers map[*taskNotificationSubscription]struct{}
	// lastLogger is the logger of the subscriber that stopped the hub. The listener sends UNLISTEN
	// after that subscriber has left, and reports a failure there.
	lastLogger *slog.Logger
	listening  atomic.Bool
	stop       context.CancelFunc
	done       chan struct{}
}

var taskNotificationHubs = struct {
	mu   sync.Mutex
	hubs map[*pgxpool.Pool]*taskNotificationHub
	// stopping holds the done channel of a hub whose last subscriber left. A hub that replaces it
	// waits for that channel, so a pool never holds two listener connections at once.
	stopping map[*pgxpool.Pool]chan struct{}
}{
	hubs:     make(map[*pgxpool.Pool]*taskNotificationHub),
	stopping: make(map[*pgxpool.Pool]chan struct{}),
}

// subscribeToTaskNotifications wakes the worker when a task becomes ready on one of its queues. It
// returns nil when the worker was configured to poll instead. NewWorker refuses a pool below 3
// connections, so the pool can always lend the listener one.
func subscribeToTaskNotifications(
	ctx context.Context,
	pool *pgxpool.Pool,
	queues []string,
	pollingOnly bool,
	logger *slog.Logger,
	wake chan<- struct{},
	onListening func(bool),
) *taskNotificationSubscription {
	if pollingOnly {
		// Run writes workhorse.worker.polling_only for this choice.
		return nil
	}
	taskNotificationHubs.mu.Lock()
	defer taskNotificationHubs.mu.Unlock()
	hub, ok := taskNotificationHubs.hubs[pool]
	if !ok {
		listenContext, stop := context.WithCancel(context.Background())
		hub = &taskNotificationHub{
			pool:        pool,
			subscribers: make(map[*taskNotificationSubscription]struct{}),
			stop:        stop,
			done:        make(chan struct{}),
		}
		taskNotificationHubs.hubs[pool] = hub
		previous := taskNotificationHubs.stopping[pool]
		go func() {
			defer close(hub.done)
			if previous != nil {
				<-previous
			}
			hub.listen(listenContext)
		}()
	}
	subscription := &taskNotificationSubscription{
		hub:         hub,
		queues:      queues,
		logger:      logger,
		wake:        wake,
		onListening: onListening,
	}
	hub.subscribers[subscription] = struct{}{}
	if hub.listening.Load() {
		if onListening != nil {
			onListening(true)
		}
		wakeWorker(wake)
	}
	return subscription
}

// isListening reports whether the shared listener holds a LISTEN, so the worker may poll slowly.
func (subscription *taskNotificationSubscription) isListening() bool {
	return subscription != nil && subscription.hub.listening.Load()
}

// close ends this worker's subscription. The last subscriber to leave stops the listener and waits
// for it to return its connection. A concurrent or later call waits for the first to finish.
func (subscription *taskNotificationSubscription) close() {
	if subscription == nil {
		return
	}
	subscription.closed.Do(subscription.leave)
}

func (subscription *taskNotificationSubscription) leave() {
	hub := subscription.hub
	taskNotificationHubs.mu.Lock()
	delete(hub.subscribers, subscription)
	if len(hub.subscribers) > 0 {
		taskNotificationHubs.mu.Unlock()
		return
	}
	hub.lastLogger = subscription.logger
	delete(taskNotificationHubs.hubs, hub.pool)
	taskNotificationHubs.stopping[hub.pool] = hub.done
	taskNotificationHubs.mu.Unlock()
	hub.stop()
	<-hub.done
	taskNotificationHubs.mu.Lock()
	if taskNotificationHubs.stopping[hub.pool] == hub.done {
		delete(taskNotificationHubs.stopping, hub.pool)
	}
	taskNotificationHubs.mu.Unlock()
}

// wakeMatching wakes every subscriber whose queues the payload names, and wakeAll wakes every
// subscriber. The listener calls them, so a subscriber added since the last wake receives the next.
func (hub *taskNotificationHub) wakeMatching(payload string) {
	taskNotificationHubs.mu.Lock()
	defer taskNotificationHubs.mu.Unlock()
	for subscription := range hub.subscribers {
		if taskNotificationMatches(payload, subscription.queues) {
			wakeWorker(subscription.wake)
		}
	}
}

func (hub *taskNotificationHub) wakeAll() {
	taskNotificationHubs.mu.Lock()
	defer taskNotificationHubs.mu.Unlock()
	for subscription := range hub.subscribers {
		wakeWorker(subscription.wake)
	}
}

func (hub *taskNotificationHub) notifyListening(listening bool) {
	taskNotificationHubs.mu.Lock()
	callbacks := make([]func(bool), 0, len(hub.subscribers))
	for subscription := range hub.subscribers {
		if subscription.onListening != nil {
			callbacks = append(callbacks, subscription.onListening)
		}
	}
	taskNotificationHubs.mu.Unlock()
	for _, callback := range callbacks {
		callback(listening)
	}
}

// report logs a listener failure through every subscriber's logger, since each worker owns its log.
// Once the last subscriber has left, it logs through that subscriber's logger.
func (hub *taskNotificationHub) report(err error) {
	taskNotificationHubs.mu.Lock()
	loggers := make([]*slog.Logger, 0, len(hub.subscribers))
	for subscription := range hub.subscribers {
		loggers = append(loggers, subscription.logger)
	}
	if len(loggers) == 0 && hub.lastLogger != nil {
		loggers = append(loggers, hub.lastLogger)
	}
	taskNotificationHubs.mu.Unlock()
	for _, logger := range loggers {
		// The record holds the error type, never the error text.
		logger.Warn(notificationListenerLogMessage, slog.String(errorTypeAttribute, fmt.Sprintf(goTypeFormat, err)))
	}
}

func (hub *taskNotificationHub) listen(ctx context.Context) {
	reconnectDelay := notificationReconnectInitial
	for ctx.Err() == nil {
		// A panic of caller code in a statement of the listener, such as in a pgx tracer, ends the
		// listen like an error, and the listener connects again after its delay (SM-2010).
		var connection *pgxpool.Conn
		err := recoverQueryPanic(func() error {
			var err error
			connection, err = hub.pool.Acquire(ctx)
			return err
		})
		listenSucceeded := false
		if err == nil {
			err = recoverQueryPanic(func() error {
				_, err := connection.Exec(ctx, listenForTasksStatement)
				return err
			})
			listenSucceeded = err == nil
		}
		if err == nil {
			hub.listening.Store(true)
			reconnectDelay = notificationReconnectInitial
			hub.notifyListening(true)
			hub.wakeAll()
			for ctx.Err() == nil {
				var notification *pgconn.Notification
				waitErr := recoverQueryPanic(func() error {
					var err error
					notification, err = connection.Conn().WaitForNotification(ctx)
					return err
				})
				if waitErr != nil {
					err = waitErr
					break
				}
				if notification.Channel == taskNotificationChannel {
					hub.wakeMatching(notification.Payload)
				}
			}
		}
		wasListening := hub.listening.Swap(false)
		if wasListening && ctx.Err() == nil {
			hub.notifyListening(false)
		}
		if connection != nil {
			hub.releaseListenConnection(ctx, connection, listenSucceeded, err)
		}
		if ctx.Err() != nil {
			return
		}

		hub.report(err)
		hub.wakeAll()
		reconnectTimer := time.NewTimer(jitterDelay(reconnectDelay))
		select {
		case <-ctx.Done():
			if !reconnectTimer.Stop() {
				<-reconnectTimer.C
			}
			return
		case <-reconnectTimer.C:
		}
		reconnectDelay = min(notificationReconnectMaximum, reconnectDelay*2)
	}
}

// releaseListenConnection returns the listen connection to the pool. A connection that may still
// listen must not serve another statement, so the listener runs UNLISTEN after each successful
// LISTEN, also when the wait failed. If UNLISTEN fails, or if LISTEN failed with an unknown result,
// the listener closes the connection, and the pool discards it.
func (hub *taskNotificationHub) releaseListenConnection(
	ctx context.Context,
	connection *pgxpool.Conn,
	listenSucceeded bool,
	listenErr error,
) {
	cleanupContext, cancelCleanup := context.WithTimeout(context.Background(), notificationCleanupTimeout)
	defer cancelCleanup()
	discard := !listenSucceeded && listenErr != nil
	if listenSucceeded {
		cleanupError := recoverQueryPanic(func() error {
			_, err := connection.Exec(cleanupContext, unlistenForTasksStatement)
			return err
		})
		if cleanupError != nil {
			discard = true
			// While the listener runs, the loop reports the failure of the wait itself.
			if ctx.Err() != nil {
				hub.report(cleanupError)
			}
		}
	}
	if discard {
		_ = recoverQueryPanic(func() error { return connection.Conn().Close(cleanupContext) })
	}
	connection.Release()
}

// pollingOnlyMonitor tracks a notification subscription for a continuous run and emits
// workhorse.worker.polling_only if the listener does not connect within the startup grace period
// or drops after having connected.
type pollingOnlyMonitor struct {
	mu            sync.Mutex
	active        bool
	listening     bool
	everListened  bool
	warned        bool
	graceDeadline time.Time
	timer         *time.Timer
	onWarn        func()
}

func startPollingOnlyMonitor(grace time.Duration, onWarn func()) *pollingOnlyMonitor {
	monitor := &pollingOnlyMonitor{
		active:        true,
		graceDeadline: time.Now().Add(grace),
		onWarn:        onWarn,
	}
	monitor.mu.Lock()
	monitor.timer = time.AfterFunc(grace, monitor.onGraceElapsed)
	monitor.mu.Unlock()
	return monitor
}

func (monitor *pollingOnlyMonitor) onListening(listening bool) {
	if monitor == nil {
		return
	}
	shouldWarn := false
	monitor.mu.Lock()
	if monitor.active {
		monitor.listening = listening
		if listening {
			monitor.everListened = true
			monitor.warned = false
			if monitor.timer != nil {
				monitor.timer.Stop()
				monitor.timer = nil
			}
		} else if !monitor.warned && (monitor.everListened || !time.Now().Before(monitor.graceDeadline)) {
			monitor.warned = true
			shouldWarn = true
		}
	}
	monitor.mu.Unlock()
	if shouldWarn {
		monitor.onWarn()
	}
}

func (monitor *pollingOnlyMonitor) onGraceElapsed() {
	shouldWarn := false
	monitor.mu.Lock()
	monitor.timer = nil
	if monitor.active && !monitor.listening && !monitor.everListened && !monitor.warned {
		monitor.warned = true
		shouldWarn = true
	}
	monitor.mu.Unlock()
	if shouldWarn {
		monitor.onWarn()
	}
}

func (monitor *pollingOnlyMonitor) stop() {
	if monitor == nil {
		return
	}
	monitor.mu.Lock()
	monitor.active = false
	if monitor.timer != nil {
		monitor.timer.Stop()
		monitor.timer = nil
	}
	monitor.mu.Unlock()
}
