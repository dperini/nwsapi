//! Fits a `:has()` route policy from native route measurements.

use nwsapi_has::has_policy::{evaluate, train, Features, Policy, Sample};
use nwsapi_has::Relationship;
use std::error::Error;
use std::io::{self, BufRead, Write};

fn run_train<R: BufRead, W: Write, E: Write>(
    reader: R,
    out: &mut W,
    err: &mut E,
) -> Result<(), Box<dyn Error>> {
    let mut training = Vec::new();
    let mut held_out = Vec::new();
    for line in reader.lines() {
        let line = line?;
        let parts: Vec<_> = line.split_whitespace().collect();
        let [split, relation, layout, anchors, witnesses, forward, inverse] = parts.as_slice()
        else {
            return Err(
                "expected: train|held-out child|descendant siblings|other anchors witnesses forward_ns inverse_ns"
                    .into(),
            );
        };
        let relationship = match *relation {
            "child" => Relationship::Child,
            "descendant" => Relationship::Descendant,
            _ => return Err(format!("unknown relationship: {relation}").into()),
        };
        let row = Sample {
            features: Features {
                relationship,
                anchors: anchors.parse()?,
                witnesses: witnesses.parse()?,
                sibling_anchors: match *layout {
                    "siblings" => true,
                    "other" => false,
                    _ => return Err(format!("unknown anchor layout: {layout}").into()),
                },
                attributes: 0,
                dense_inverse: false,
            },
            forward_ns: forward.parse()?,
            inverse_ns: inverse.parse()?,
        };
        match *split {
            "train" => training.push(row),
            "held-out" => held_out.push(row),
            _ => return Err(format!("unknown split: {split}").into()),
        }
    }
    let policy = train(&training);
    let training = evaluate(policy, &training).ok_or("invalid or missing training timings")?;
    let held_out = evaluate(policy, &held_out).ok_or("invalid or missing held-out timings")?;
    let promote = training.passes_gate() && held_out.passes_gate();
    writeln!(err, "training  {training:?}")?;
    writeln!(err, "held-out  {held_out:?}")?;
    writeln!(err, "candidate {policy:?}")?;
    writeln!(err, "promoted  {promote}")?;
    let emitted = if promote { policy } else { Policy::default() };
    writeln!(
        out,
        "pub(super) const NATIVE_HAS_POLICY: Policy = {emitted:#?};"
    )?;
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    run_train(stdin.lock(), &mut stdout, &mut stderr)
}

#[cfg(test)]
mod tests {
    use super::run_train;
    use std::io::Cursor;

    #[test]
    fn train_has_parses_rows_and_emits_policy() {
        let input = "\
train child siblings 10 5 100 500
train descendant other 20 80 400 100
held-out child siblings 10 5 110 520
held-out descendant other 20 80 420 110
";
        let mut out = Vec::new();
        let mut err = Vec::new();
        run_train(Cursor::new(input), &mut out, &mut err).expect("valid training input");
        let stdout = String::from_utf8(out).expect("utf8 stdout");
        let stderr = String::from_utf8(err).expect("utf8 stderr");
        assert!(stdout.contains("NATIVE_HAS_POLICY"));
        assert!(stderr.contains("promoted"));
    }

    #[test]
    fn train_has_falls_back_to_default_policy_when_gate_fails() {
        // Contradictory held-out timings cause the trained policy to fail the gate.
        let input = "\
train child siblings 10 5 100 500
train descendant other 20 80 400 100
held-out child siblings 10 5 5000 10
held-out descendant other 20 80 10 5000
";
        let mut out = Vec::new();
        let mut err = Vec::new();
        run_train(Cursor::new(input), &mut out, &mut err).expect("valid input");
        let stdout = String::from_utf8(out).expect("utf8 stdout");
        let stderr = String::from_utf8(err).expect("utf8 stderr");
        assert!(stdout.contains("NATIVE_HAS_POLICY"));
        assert!(stderr.contains("promoted  false"));
    }

    #[test]
    fn train_has_rejects_malformed_inputs() {
        for (bad, needle) in [
            ("too few fields\n", "expected:"),
            ("train sibling other 10 5 100 200\n", "unknown relationship"),
            ("train child bogus 10 5 100 200\n", "unknown anchor layout"),
            ("dev child other 10 5 100 200\n", "unknown split"),
            (
                "train child siblings 10 5 100 200\n",
                "missing held-out timings",
            ),
            ("", "missing training timings"),
        ] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let res = run_train(Cursor::new(bad), &mut out, &mut err);
            assert!(res.is_err(), "expected error for {bad:?}");
            assert!(
                res.unwrap_err().to_string().contains(needle),
                "missing {needle:?} for {bad:?}"
            );
        }
    }
}
