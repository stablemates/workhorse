//! A meter provider whose instruments panic on each value. A test registers it as the global meter
//! provider to show that a failing meter does not change the result of an operation.

use std::sync::Arc;

use opentelemetry::metrics::{
    Counter, Histogram, HistogramBuilder, InstrumentBuilder, InstrumentProvider, Meter,
    MeterProvider, SyncInstrument,
};
use opentelemetry::{InstrumentationScope, KeyValue};

/// The global meter provider of a test whose instruments panic on each value.
pub struct PanickingMeterProvider;

impl MeterProvider for PanickingMeterProvider {
    fn meter_with_scope(&self, _scope: InstrumentationScope) -> Meter {
        Meter::new(Arc::new(PanickingInstruments))
    }
}

struct PanickingInstruments;

struct PanickingInstrument;

impl<T> SyncInstrument<T> for PanickingInstrument {
    fn measure(&self, _measurement: T, _attributes: &[KeyValue]) {
        panic!("the meter failed");
    }
}

impl InstrumentProvider for PanickingInstruments {
    fn u64_counter(&self, _builder: InstrumentBuilder<'_, Counter<u64>>) -> Counter<u64> {
        Counter::new(Arc::new(PanickingInstrument))
    }

    fn f64_counter(&self, _builder: InstrumentBuilder<'_, Counter<f64>>) -> Counter<f64> {
        Counter::new(Arc::new(PanickingInstrument))
    }

    fn f64_histogram(&self, _builder: HistogramBuilder<'_, Histogram<f64>>) -> Histogram<f64> {
        Histogram::new(Arc::new(PanickingInstrument))
    }

    fn u64_histogram(&self, _builder: HistogramBuilder<'_, Histogram<u64>>) -> Histogram<u64> {
        Histogram::new(Arc::new(PanickingInstrument))
    }
}
