package run.workhorse.kotlin

import java.lang.reflect.ParameterizedType
import java.time.Duration
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import run.workhorse.BatchOptions
import run.workhorse.Worker
import run.workhorse.testing.ScratchDataSource

/** The type that `WorkerScope.handle` and `handleBatch` register for each reified payload type. */
class PayloadTypeTest {
  @Test
  fun suspendAndBatchHandlersKeepTheVersionOfTheFirstRegistration() {
    val scope = WorkerScope(Worker.builder(ScratchDataSource(true)))
    val batch = BatchOptions(1, Duration.ZERO)
    scope.handleVersioned<List<Int>>("work", "v1") { _, payload -> payload.single() }
    scope.handleBatchVersioned<List<Int>>("work", "v1", batch) { emptyList() }
    assertThrows<IllegalArgumentException> {
      scope.handleVersioned<List<Int>>("work", "v2") { _, payload -> payload.single() }
    }
    assertThrows<IllegalArgumentException> {
      scope.handleBatch<List<Int>>("work", batch) { emptyList() }
    }
  }

  @Test
  fun keepsTheTypeArgumentsOfEachPayloadType() {
    assertEquals(Long::class.javaObjectType, javaTypeOf<Long>())
    assertEquals(Any::class.java, javaTypeOf<Any?>())
    assertEquals(LongArray::class.java, javaTypeOf<LongArray>())
    val list = javaTypeOf<List<String>>() as ParameterizedType
    assertEquals(List::class.java, list.rawType)
    assertEquals(listOf(String::class.java), list.actualTypeArguments.toList())
  }
}
