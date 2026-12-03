package dashboard

import (
	"context"
)

func (service *backend) system(ctx context.Context, input any, _ string) (any, error) {
	value, err := document(input)
	if err != nil {
		return nil, err
	}
	health, err := service.queueHealth(ctx)
	if err != nil {
		return nil, err
	}
	query := make(map[string]any, len(value)+1)
	for key, item := range value {
		query[key] = item
	}
	query["health"] = health
	value = query
	return service.jsonQuery(
		ctx,
		"SELECT workhorse.dashboard_system_v1($1::jsonb) AS result",
		string(mustJSON(value)),
	)
}
