//! Reproducible Zen/CEL research probe; no production engine changes.
//! Run with `cargo run --release -p bayou-bench --example cel_comparison -- semantics|bench`.
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::HashMap;
use std::hint::black_box;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering::Relaxed};
use std::time::{Duration, Instant};

use cel::common::types::{
    CelBool, CelDouble, CelInt, CelList, CelMap, CelMapKey, CelNull, CelString, CelUInt,
};
use cel::common::value::Val;
use cel::{Context, Env, Program, Value as Cel};
use serde_json::{Value as Json, json};
use zen_expression::{Isolate, Variable as Zen};

struct CountingAllocator;
static TRACK: AtomicBool = AtomicBool::new(false);
static CALLS: AtomicU64 = AtomicU64::new(0);
static BYTES: AtomicU64 = AtomicU64::new(0);
static LIVE: AtomicI64 = AtomicI64::new(0);
static PEAK: AtomicI64 = AtomicI64::new(0);

fn allocated(size: usize) {
    CALLS.fetch_add(1, Relaxed);
    BYTES.fetch_add(size as u64, Relaxed);
    let live = LIVE.fetch_add(size as i64, Relaxed) + size as i64;
    PEAK.fetch_max(live, Relaxed);
}

// SAFETY: all allocation operations delegate to System with the original layout.
// Counters never inspect pointers or allocate. Tracking runs on one thread only.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() && TRACK.load(Relaxed) {
            allocated(layout.size());
        }
        p
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc_zeroed(layout) };
        if !p.is_null() && TRACK.load(Relaxed) {
            allocated(layout.size());
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        if TRACK.load(Relaxed) {
            LIVE.fetch_sub(layout.size() as i64, Relaxed);
        }
        unsafe { System.dealloc(p, layout) };
    }
    unsafe fn realloc(&self, p: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let result = unsafe { System.realloc(p, layout, size) };
        if !result.is_null() && TRACK.load(Relaxed) {
            LIVE.fetch_sub(layout.size() as i64, Relaxed);
            allocated(size);
        }
        result
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

/// Explicit numeric adapter: serde_json arbitrary_precision numbers must not
/// pass through CEL's generic Serialize adapter (see the semantics probe).
fn cel_value(value: &Json) -> Result<Cel, String> {
    Ok(match value {
        Json::Null => Cel::Null,
        Json::Bool(v) => Cel::Bool(*v),
        Json::String(v) => Cel::String(Arc::new(v.clone())),
        Json::Number(v) => {
            if let Some(n) = v.as_i64() {
                Cel::Int(n)
            } else if let Some(n) = v.as_u64() {
                Cel::UInt(n)
            } else if let Some(n) = v.as_f64().filter(|n| n.is_finite()) {
                Cel::Float(n)
            } else {
                return Err(format!("not a finite CEL number: {v}"));
            }
        }
        Json::Array(v) => Cel::List(
            v.iter()
                .map(cel_value)
                .collect::<Result<Vec<_>, _>>()?
                .into(),
        ),
        Json::Object(v) => Cel::Map(
            v.iter()
                .map(|(k, v)| Ok((k.clone(), cel_value(v)?)))
                .collect::<Result<HashMap<_, _>, String>>()?
                .into(),
        ),
    })
}

fn cel_context(value: &Json, env: &Arc<Env>) -> Result<Context<'static>, String> {
    let mut ctx = Context::with_env(env.clone());
    for (k, v) in value.as_object().ok_or("event must be an object")? {
        ctx.add_variable_from_value(k, cel_value(v)?);
    }
    Ok(ctx)
}

// A more efficient adapter consumes the parsed JSON and binds native Val objects,
// avoiding the intermediate public Value tree and its recursive conversion.
fn cel_native(value: Json) -> Result<Box<dyn Val>, String> {
    Ok(match value {
        Json::Null => Box::new(CelNull),
        Json::Bool(v) => Box::new(CelBool::from(v)),
        Json::String(v) => Box::new(CelString::from(v)),
        Json::Number(v) => {
            if let Some(n) = v.as_i64() {
                Box::new(CelInt::from(n))
            } else if let Some(n) = v.as_u64() {
                Box::new(CelUInt::from(n))
            } else if let Some(n) = v.as_f64().filter(|n| n.is_finite()) {
                Box::new(CelDouble::from(n))
            } else {
                return Err(format!("not a finite CEL number: {v}"));
            }
        }
        Json::Array(v) => Box::new(CelList::from(
            v.into_iter()
                .map(cel_native)
                .collect::<Result<Vec<_>, _>>()?,
        )),
        Json::Object(v) => Box::new(CelMap::from(
            v.into_iter()
                .map(|(k, v)| Ok((CelMapKey::from(k), cel_native(v)?)))
                .collect::<Result<HashMap<_, _>, String>>()?,
        )),
    })
}

fn cel_context_native(value: Json, env: &Arc<Env>) -> Context<'static> {
    let Json::Object(value) = value else {
        panic!("expected object")
    };
    let mut ctx = Context::with_env(env.clone());
    for (k, v) in value {
        ctx.add_variable_as_val(k, cel_native(v).unwrap());
    }
    ctx
}

fn zen_text(value: Zen) -> String {
    match value {
        Zen::Number(n) => format!("number:{n}"),
        Zen::String(s) => format!("string:{s}"),
        Zen::Bool(b) => format!("bool:{b}"),
        Zen::Null => "null".into(),
        other => format!("{other:?}"),
    }
}

fn cel_text(value: Cel) -> String {
    match value {
        Cel::Int(n) => format!("int:{n}"),
        Cel::UInt(n) => format!("uint:{n}"),
        Cel::Float(n) => format!("double:{n:?}"),
        Cel::String(s) => format!("string:{s}"),
        Cel::Bool(b) => format!("bool:{b}"),
        Cel::Null => "null".into(),
        other => format!("{other:?}"),
    }
}

fn zen_run(source: &str, raw: &str) -> String {
    let value: Zen = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => return format!("input_error:{e}"),
    };
    let compiled = match Isolate::new().compile_standard(source) {
        Ok(p) => p,
        Err(e) => return format!("compile_error:{e}"),
    };
    match compiled.evaluate(value) {
        Ok(v) => zen_text(v),
        Err(e) => format!("eval_error:{e}"),
    }
}

fn cel_run(source: &str, raw: &str, env: &Arc<Env>) -> String {
    let input: Json = serde_json::from_str(raw).unwrap();
    let ctx = match cel_context(&input, env) {
        Ok(v) => v,
        Err(e) => return format!("input_error:{e}"),
    };
    let compiled = match Program::compile(source) {
        Ok(v) => v,
        Err(e) => return format!("compile_error:{e}"),
    };
    match compiled.execute(&ctx) {
        Ok(v) => cel_text(v),
        Err(e) => format!("eval_error:{e}"),
    }
}

fn semantics() {
    let env = Arc::new(Env::stdlib());
    let cases = [
        ("json integer token", "v + 1", "v + 1", r#"{"v":42}"#),
        ("json float token", "v + 1", "v + 1", r#"{"v":42.0}"#),
        ("json exponent token", "v + 1", "v + 1", r#"{"v":42e0}"#),
        (
            "has null member",
            "payload.x != null",
            "has(payload.x)",
            r#"{"payload":{"x":null}}"#,
        ),
        (
            "has missing parent",
            "payload.x != null",
            "has(payload.x)",
            "{}",
        ),
        (
            "null and missing fallback",
            "payload.x ?? 0",
            "has(payload.x) && payload.x != null ? payload.x : 0",
            r#"{"payload":{"x":null}}"#,
        ),
        ("uppercase", "upper('us')", "upper('us')", "{}"),
        (
            "round decimal",
            "round(36.646, 2)",
            "round(36.646, 2)",
            "{}",
        ),
        ("average", "avg([1,2,3])", "avg([1,2,3])", "{}"),
        (
            "all macro",
            "all([1,2,3], # > 0)",
            "[1,2,3].all(x, x > 0)",
            "{}",
        ),
        (
            "some macro",
            "some([1,2,3], # > 2)",
            "[1,2,3].exists(x, x > 2)",
            "{}",
        ),
        ("power", "2 ^ 3", "2 ^ 3", "{}"),
        (
            "timestamp year",
            "d('2026-09-05T12:30:00Z').year()",
            "timestamp('2026-09-05T12:30:00Z').getFullYear()",
            "{}",
        ),
        (
            "decimal path",
            "payload.amount",
            "payload.amount",
            r#"{"payload":{"amount":42.5}}"#,
        ),
        (
            "missing leaf",
            "payload.missing",
            "payload.missing",
            r#"{"payload":{}}"#,
        ),
        ("missing root", "missing.value", "missing.value", "{}"),
        (
            "explicit null",
            "payload.amount",
            "payload.amount",
            r#"{"payload":{"amount":null}}"#,
        ),
        (
            "null parent",
            "payload.amount",
            "payload.amount",
            r#"{"payload":null}"#,
        ),
        (
            "fallback",
            "payload.missing ?? 0",
            "has(payload.missing) ? payload.missing : 0",
            r#"{"payload":{}}"#,
        ),
        (
            "null fallback",
            "payload.amount ?? 0",
            "has(payload.amount) ? payload.amount : 0",
            r#"{"payload":{"amount":null}}"#,
        ),
        (
            "bracket key",
            "payload['a.b']",
            "payload['a.b']",
            r#"{"payload":{"a.b":7}}"#,
        ),
        (
            "array index",
            "items[0].value",
            "items[0].value",
            r#"{"items":[{"value":5}]}"#,
        ),
        ("out of bounds", "items[5]", "items[5]", r#"{"items":[1]}"#),
        (
            "negative index",
            "items[-1]",
            "items[-1]",
            r#"{"items":[1,2]}"#,
        ),
        ("integer division", "5 / 2", "5 / 2", "{}"),
        (
            "mixed numeric arithmetic",
            "payload.amount + 0.5",
            "payload.amount + 0.5",
            r#"{"payload":{"amount":42}}"#,
        ),
        (
            "explicit numeric cast",
            "payload.amount + 0.5",
            "double(payload.amount) + 0.5",
            r#"{"payload":{"amount":42}}"#,
        ),
        (
            "decimal equality",
            "0.1 + 0.2 == 0.3",
            "0.1 + 0.2 == 0.3",
            "{}",
        ),
        ("int double equality", "1 == 1.0", "1 == 1.0", "{}"),
        ("string number equality", "'1' == 1", "'1' == 1", "{}"),
        ("decimal remainder", "5.5 % 2", "5.5 % 2", "{}"),
        (
            "numeric string addition",
            "'value=' + 1",
            "'value=' + 1",
            "{}",
        ),
        ("division by zero", "1 / 0", "1 / 0", "{}"),
        ("double division by zero", "1.0 / 0.0", "1.0 / 0.0", "{}"),
        (
            "integer overflow",
            "9223372036854775807 + 1",
            "9223372036854775807 + 1",
            "{}",
        ),
        ("large exact integer", "v", "v", r#"{"v":9007199254740993}"#),
        (
            "unsigned maximum",
            "v",
            "v",
            r#"{"v":18446744073709551615}"#,
        ),
        ("beyond u64", "v", "v", r#"{"v":18446744073709551617}"#),
        (
            "precision sensitive decimal",
            "v",
            "v",
            r#"{"v":0.1234567890123456789012345678}"#,
        ),
        ("input overflow", "v", "v", r#"{"v":1e400}"#),
        ("input underflow", "v", "v", r#"{"v":1e-400}"#),
        (
            "logical short circuit",
            "false and missing.x > 0",
            "false && missing.x > 0",
            "{}",
        ),
        (
            "error then false",
            "missing.x > 0 and false",
            "missing.x > 0 && false",
            "{}",
        ),
        ("nonboolean logical input", "1 and true", "1 && true", "{}"),
        (
            "membership",
            "'us' in regions",
            "'us' in regions",
            r#"{"regions":["us","eu"]}"#,
        ),
        (
            "map",
            "map(items, #.value * 2)",
            "items.map(x, x.value * 2)",
            r#"{"items":[{"value":2},{"value":3}]}"#,
        ),
        (
            "filter",
            "filter(items, #.value > 2)",
            "items.filter(x, x.value > 2)",
            r#"{"items":[{"value":2},{"value":3}]}"#,
        ),
        ("sum", "sum(items)", "items.sum()", r#"{"items":[1,2,3]}"#),
        (
            "string contains",
            "contains(name, 'pay')",
            "name.contains('pay')",
            r#"{"name":"payments-api"}"#,
        ),
        (
            "unicode length",
            "len(name)",
            "size(name)",
            r#"{"name":"é🙂"}"#,
        ),
        (
            "regex",
            "matches(name, '^pay')",
            "name.matches('^pay')",
            r#"{"name":"payments-api"}"#,
        ),
        (
            "conditional",
            "accepted ? amount : 0",
            "accepted ? amount : 0",
            r#"{"accepted":true,"amount":42.5}"#,
        ),
        (
            "array item scope",
            "item.value + event.offset",
            "item.value + event.offset",
            r#"{"event":{"offset":1},"item":{"value":3}}"#,
        ),
        (
            "optional syntax",
            "payload?.missing",
            "payload.?missing.orValue(0)",
            r#"{"payload":{}}"#,
        ),
        ("unknown function", "madeUp(1)", "madeUp(1)", "{}"),
        ("bad syntax", "1 +", "1 +", "{}"),
    ];
    let results: Vec<_> = cases
        .into_iter()
        .map(|(name, z, c, raw)| {
            json!({
                "name":name,"input":raw,"zen_expression":z,"cel_expression":c,
                "zen":zen_run(z, raw),"cel":cel_run(c,raw,&env),
            })
        })
        .collect();
    // These observations anchor the report. Fail loudly if a version or adapter
    // change silently invalidates the recorded conclusions.
    assert_eq!(zen_run("5 / 2", "{}"), "number:2.50");
    assert_eq!(cel_run("5 / 2", "{}", &env), "int:2");
    assert_eq!(zen_run("0.1 + 0.2 == 0.3", "{}"), "bool:true");
    assert_eq!(cel_run("0.1 + 0.2 == 0.3", "{}", &env), "bool:false");
    assert_eq!(zen_run("payload.x", r#"{"payload":{}}"#), "null");
    assert!(cel_run("payload.x", r#"{"payload":{}}"#, &env).starts_with("eval_error:"));
    assert!(
        cel_run("payload.amount + 0.5", r#"{"payload":{"amount":42}}"#, &env)
            .starts_with("eval_error:")
    );
    assert!(matches!(
        cel::to_value(serde_json::from_str::<Json>("42.5").unwrap()).unwrap(),
        Cel::Map(_)
    ));
    let serde_cases: Vec<_> = ["42", "42.5", "9007199254740993", "1e-400"].into_iter().map(|s| {
        let v: Json = serde_json::from_str(s).unwrap();
        json!({"json":s,"generic_to_value":format!("{:?}",cel::to_value(&v)),"explicit_adapter":format!("{:?}",cel_value(&v))})
    }).collect();
    let fixtures: Json = serde_json::from_str(include_str!(
        "../../../fixtures/extraction/zen-cross-runtime.json"
    ))
    .unwrap();
    let fixtures: Vec<_> = fixtures.as_array().unwrap().iter().map(|f| {
        let raw = f["event"].to_string();
        let source = f["valueExpression"].as_str().unwrap();
        json!({"name":f["name"],"zen_value":zen_run(source,&raw),"cel_value":cel_run(source,&raw,&env),
          "zen_filter":f["filterExpression"].as_str().map(|s|zen_run(s,&raw)),
          "cel_filter":f["filterExpression"].as_str().map(|s|cel_run(s,&raw,&env))})
    }).collect();
    // Compiled programs can be shared by axum workers; inputs stay thread-local.
    fn send_sync<T: Send + Sync>() {}
    send_sync::<Program>();
    send_sync::<zen_expression::Expression<zen_expression::expression::Standard>>();
    send_sync::<Cel>();
    let p = Arc::new(Program::compile("payload.amount * 2").unwrap());
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let p = p.clone();
            let env = env.clone();
            std::thread::spawn(move || {
                let ctx = cel_context(&json!({"payload":{"amount":21}}), &env).unwrap();
                for _ in 0..10_000 {
                    assert_eq!(p.execute(&ctx).unwrap(), Cel::Int(42));
                }
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    println!("{}",serde_json::to_string_pretty(&json!({"cases":results,"serde_adapter":serde_cases,"shared_fixtures":fixtures,"concurrency":"8 threads x 10,000 passed"})).unwrap());
}

fn memory<T>(mut f: impl FnMut() -> T) -> Json {
    drop(f()); // Warm caches before counting.
    CALLS.store(0, Relaxed);
    BYTES.store(0, Relaxed);
    LIVE.store(0, Relaxed);
    PEAK.store(0, Relaxed);
    TRACK.store(true, Relaxed);
    let output = black_box(f());
    let calls = CALLS.load(Relaxed);
    let bytes = BYTES.load(Relaxed);
    let peak = PEAK.load(Relaxed);
    let retained = LIVE.load(Relaxed);
    drop(output);
    let after_drop = LIVE.load(Relaxed);
    TRACK.store(false, Relaxed);
    json!({"allocations":calls,"allocated_bytes":bytes,"peak_live_bytes":peak,"retained_bytes":retained,"after_drop_bytes":after_drop})
}

fn bench<T, U>(name: &str, mut z: impl FnMut() -> T, mut c: impl FnMut() -> U) -> Json {
    fn sample<T>(f: &mut impl FnMut() -> T, n: usize) -> f64 {
        let t = Instant::now();
        for _ in 0..n {
            black_box(f());
        }
        t.elapsed().as_nanos() as f64 / n as f64
    }
    fn iterations<T>(f: &mut impl FnMut() -> T) -> usize {
        let mut n = 1;
        loop {
            let ns = sample(f, n);
            if ns * n as f64 > 5_000_000.0 {
                return (50_000_000.0 / ns).ceil() as usize;
            }
            n *= 2;
        }
    }
    let zm = memory(&mut z);
    let cm = memory(&mut c);
    let zn = iterations(&mut z);
    let cn = iterations(&mut c);
    let mut zs = Vec::new();
    let mut cs = Vec::new();
    for i in 0..9 {
        if i % 2 == 0 {
            zs.push(sample(&mut z, zn));
            cs.push(sample(&mut c, cn));
        } else {
            cs.push(sample(&mut c, cn));
            zs.push(sample(&mut z, zn));
        }
    }
    fn stats(mut samples: Vec<f64>) -> Json {
        samples.sort_by(f64::total_cmp);
        json!({"median_ns":samples[4],"min_ns":samples[0],"max_ns":samples[8],"samples_ns":samples})
    }
    eprintln!("measured {name}");
    json!({"name":name,"zen":{"time":stats(zs),"memory":zm},"cel":{"time":stats(cs),"memory":cm}})
}

fn benchmarks() {
    let env = Arc::new(Env::stdlib());
    let raws: Vec<_> = (0..64)
        .map(|i| serde_json::to_string(&bayou_bench::realistic_event(i)).unwrap())
        .collect();
    let zv: Vec<Zen> = raws
        .iter()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    let cv: Vec<_> = raws
        .iter()
        .map(|s| cel_context(&serde_json::from_str::<Json>(s).unwrap(), &env).unwrap())
        .collect();
    let expressions = [
        ("path", "value", "value"),
        ("nested_path", "attributes.currency", "attributes.currency"),
        ("arithmetic", "value * 1.2 + 0.5", "value * 1.2 + 0.5"),
        (
            "filter_pass",
            "environment == 'production' and attributes.currency == 'USD' and value > 30",
            "environment == 'production' && attributes.currency == 'USD' && value > 30.0",
        ),
        (
            "filter_skip",
            "environment == 'staging' and value > 30",
            "environment == 'staging' && value > 30.0",
        ),
        ("string", "service + ':' + region", "service + ':' + region"),
        ("missing_path", "attributes.absent", "attributes.absent"),
        (
            "regex",
            "matches(service, '^payments-[a-z]+$')",
            "service.matches('^payments-[a-z]+$')",
        ),
    ];
    let mut out = Vec::new();
    for (name, z, c) in expressions {
        let zp = Isolate::new().compile_standard(z).unwrap();
        let cp = Program::compile(c).unwrap();
        // Only the intentionally mismatched missing-path case may error.
        if name != "missing_path" {
            for i in 0..64 {
                let a = zp.evaluate(zv[i].clone()).unwrap();
                let b = cp.execute(&cv[i]).unwrap();
                let direct = cel_context_native(serde_json::from_str(&raws[i]).unwrap(), &env);
                assert_eq!(cp.execute(&direct).unwrap(), b);
                match (&a, &b) {
                    (Zen::Number(a), Cel::Float(b)) => {
                        assert!((a.to_string().parse::<f64>().unwrap() - b).abs() < 1e-10)
                    }
                    (Zen::Bool(a), Cel::Bool(b)) => assert_eq!(a, b),
                    (Zen::String(a), Cel::String(b)) => assert_eq!(a.as_str(), b.as_str()),
                    _ => panic!("incomparable results {a:?} {b:?}"),
                }
            }
        }
        let (mut zi, mut ci) = (0, 0);
        out.push(bench(
            &format!("eval/{name}"),
            || {
                zi = (zi + 1) % 64;
                zp.evaluate(black_box(zv[zi].clone()))
            },
            || {
                ci = (ci + 1) % 64;
                cp.execute(black_box(&cv[ci]))
            },
        ));
    }
    for (name, z, c) in expressions.into_iter().take(4) {
        out.push(bench(
            &format!("compile/{name}"),
            || Isolate::new().compile_standard(black_box(z)).unwrap(),
            || Program::compile(black_box(c)).unwrap(),
        ));
    }
    let (mut zi, mut ci) = (0, 0);
    out.push(bench(
        "prepare/realistic",
        || {
            zi = (zi + 1) % 64;
            serde_json::from_str::<Zen>(black_box(&raws[zi])).unwrap()
        },
        || {
            ci = (ci + 1) % 64;
            cel_context(
                &serde_json::from_str::<Json>(black_box(&raws[ci])).unwrap(),
                &env,
            )
            .unwrap()
        },
    ));
    for k in [1, 10, 100] {
        let zp = Isolate::new().compile_standard("value").unwrap();
        let cp = Program::compile("value").unwrap();
        let (mut zi, mut ci) = (0, 0);
        out.push(bench(
            &format!("parse_eval/realistic_k{k}"),
            || {
                zi = (zi + 1) % 64;
                let v = serde_json::from_str::<Zen>(black_box(&raws[zi])).unwrap();
                for _ in 0..k {
                    black_box(zp.evaluate(v.clone()).unwrap());
                }
            },
            || {
                ci = (ci + 1) % 64;
                let ctx = cel_context(
                    &serde_json::from_str::<Json>(black_box(&raws[ci])).unwrap(),
                    &env,
                )
                .unwrap();
                for _ in 0..k {
                    black_box(cp.execute(&ctx).unwrap());
                }
            },
        ));
    }
    for n in [32, 1024] {
        let event = bayou_bench::array_schedule_event(n);
        let raw = event.to_string();
        let z: Zen = serde_json::from_str(&raw).unwrap();
        let c = cel_context(&event, &env).unwrap();
        let zp = Isolate::new()
            .compile_standard("map(data, #.value * 2)")
            .unwrap();
        let cp = Program::compile("data.map(x, x.value * 2.0)").unwrap();
        let za = zp.evaluate(z.clone()).unwrap();
        let ca = cp.execute(&c).unwrap();
        let Zen::Array(za) = za else { panic!() };
        let Cel::List(ca) = ca else { panic!() };
        assert_eq!(za.borrow().len(), n);
        assert_eq!(ca.len(), n);
        for (i, (a, b)) in za.borrow().iter().zip(ca.iter()).enumerate() {
            assert_eq!(
                a.as_number().unwrap().to_string().parse::<f64>().unwrap(),
                (i + 1) as f64 * 2.0
            );
            assert_eq!(b, &Cel::Float((i + 1) as f64 * 2.0));
        }
        out.push(bench(
            &format!("eval/map_{n}"),
            || zp.evaluate(black_box(z.clone())).unwrap(),
            || cp.execute(black_box(&c)).unwrap(),
        ));
        out.push(bench(
            &format!("prepare/array_{n}"),
            || serde_json::from_str::<Zen>(black_box(&raw)).unwrap(),
            || {
                cel_context(
                    &serde_json::from_str::<Json>(black_box(&raw)).unwrap(),
                    &env,
                )
                .unwrap()
            },
        ));
        out.push(bench(
            &format!("prepare_native/array_{n}"),
            || serde_json::from_str::<Zen>(black_box(&raw)).unwrap(),
            || cel_context_native(serde_json::from_str(black_box(&raw)).unwrap(), &env),
        ));

        // Bayou's declared array row source is a Rust loop, not a map expression.
        // Both cases prepare one item scope per definition/event and reuse it.
        let zp = Isolate::new().compile_standard("item.value").unwrap();
        let cp = Program::compile("item.value").unwrap();
        let Zen::Array(items) = z.dot("data").unwrap() else {
            panic!()
        };
        let citems: Vec<_> = event["data"]
            .as_array()
            .unwrap()
            .iter()
            .cloned()
            .map(|v| cel_native(v).unwrap())
            .collect();
        let mut parent = Context::with_env(env.clone());
        parent.add_variable_as_val("event", cel_native(event.clone()).unwrap());
        out.push(bench(
            &format!("fanout_native/{n}"),
            || {
                let scope = Zen::empty_object();
                let _ = scope.dot_insert("event", z.shallow_clone());
                let _ = scope.dot_insert("item", Zen::Null);
                for item in items.borrow().iter() {
                    let _ = scope.dot_insert("item", item.shallow_clone());
                    black_box(zp.evaluate(scope.shallow_clone()).unwrap());
                }
            },
            || {
                let mut scope = parent.new_inner_scope();
                for item in &citems {
                    scope.add_variable_as_val("item", item.clone_as_boxed());
                    black_box(cp.execute(&scope).unwrap());
                }
            },
        ));
    }
    let (mut zi, mut ci) = (0, 0);
    out.push(bench(
        "prepare_native/realistic",
        || {
            zi = (zi + 1) % 64;
            serde_json::from_str::<Zen>(black_box(&raws[zi])).unwrap()
        },
        || {
            ci = (ci + 1) % 64;
            cel_context_native(serde_json::from_str(black_box(&raws[ci])).unwrap(), &env)
        },
    ));
    for k in [1, 10, 100] {
        for filtered in [false, true] {
            let zs = if filtered {
                "value * 1.2 + 0.5"
            } else {
                "value"
            };
            let zp = Isolate::new().compile_standard(zs).unwrap();
            let cp = Program::compile(zs).unwrap();
            let zf = Isolate::new()
                .compile_standard(
                    "environment == 'production' and attributes.currency == 'USD' and value > 30",
                )
                .unwrap();
            let cf = Program::compile(
                "environment == 'production' && attributes.currency == 'USD' && value > 30.0",
            )
            .unwrap();
            let (mut zi, mut ci) = (0, 0);
            let mode = if filtered { "filter_value" } else { "path" };
            out.push(bench(
                &format!("parse_eval_native/{mode}_k{k}"),
                || {
                    zi = (zi + 1) % 64;
                    let v = serde_json::from_str::<Zen>(black_box(&raws[zi])).unwrap();
                    for _ in 0..k {
                        if filtered && !zf.evaluate(v.clone()).unwrap().as_bool().unwrap() {
                            continue;
                        }
                        black_box(zp.evaluate(v.clone()).unwrap());
                    }
                },
                || {
                    ci = (ci + 1) % 64;
                    let ctx = cel_context_native(
                        serde_json::from_str(black_box(&raws[ci])).unwrap(),
                        &env,
                    );
                    for _ in 0..k {
                        if filtered && cf.execute(&ctx).unwrap() != Cel::Bool(true) {
                            continue;
                        }
                        black_box(cp.execute(&ctx).unwrap());
                    }
                },
            ));
        }
    }
    let zsrc = "environment == 'production' and attributes.currency == 'USD' and value > 30";
    let csrc = "environment == 'production' && attributes.currency == 'USD' && value > 30.0";
    let compiled_memory = json!({
        "zen_1000_filters":memory(||(0..1000).map(|_|Isolate::new().compile_standard(zsrc).unwrap()).collect::<Vec<_>>()),
        "cel_1000_filters":memory(||(0..1000).map(|_|Program::compile(csrc).unwrap()).collect::<Vec<_>>()),
        "cel_shared_stdlib":memory(||Arc::new(Env::stdlib())),
        "cel_default_context":memory(Context::default),
    });
    println!("{}",serde_json::to_string_pretty(&json!({"versions":{"zen":"0.55.1","cel":"0.14.5"},"fixture_bytes":raws[0].len(),"samples":9,"target_sample_ms":Duration::from_millis(50).as_millis(),"measurements":out,"retained":compiled_memory})).unwrap());
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("semantics") => semantics(),
        Some("bench") => benchmarks(),
        _ => panic!("usage: cel_comparison semantics|bench"),
    }
}
