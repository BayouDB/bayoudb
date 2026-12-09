//! Construct Zen values directly, without its lossy f64 fallback for JSON numbers.

use std::fmt;

use rust_decimal::Decimal;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use zen_types::variable::{Variable, VariableMap};

pub(crate) struct ExactVariable(pub Variable);

impl<'de> Deserialize<'de> for ExactVariable {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(ExactVisitor).map(Self)
    }
}

struct ExactVisitor;

impl<'de> Visitor<'de> for ExactVisitor {
    type Value = Variable;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JSON with exactly representable decimal numbers")
    }

    fn visit_unit<E: de::Error>(self) -> Result<Variable, E> {
        Ok(Variable::Null)
    }

    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Variable, E> {
        Ok(Variable::Bool(value))
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Variable, E> {
        Ok(Variable::Number(value.into()))
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Variable, E> {
        Ok(Variable::Number(value.into()))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Variable, E> {
        Ok(Variable::String(value.into()))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Variable, A::Error> {
        let mut values = Vec::with_capacity(seq.size_hint().unwrap_or_default());
        while let Some(ExactVariable(value)) = seq.next_element()? {
            values.push(value);
        }
        Ok(Variable::from_array(values))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Variable, A::Error> {
        let mut values = VariableMap::with_capacity(map.size_hint().unwrap_or_default());
        while let Some(key) = map.next_key::<String>()? {
            // serde_json's arbitrary_precision protocol. As with serde_json's
            // own Number/Value visitors, this reserved first key denotes a number.
            if values.is_empty() && key == "$serde_json::private::Number" {
                let text = map.next_value::<String>()?;
                let number =
                    exact_decimal(&text).ok_or_else(|| de::Error::custom("number out of range"))?;
                return Ok(Variable::Number(number));
            }
            let ExactVariable(value) = map.next_value()?;
            values.insert(key.into(), value);
        }
        Ok(Variable::from_object(values))
    }
}

/// Normalize the coefficient and scale before constructing Decimal. No f64,
/// rounded scientific parser, or intermediate JSON DOM is involved.
fn exact_decimal(text: &str) -> Option<Decimal> {
    // Preserve the original scale where Decimal can represent the token as-is.
    // Normalize only scientific notation or redundant precision beyond its limit.
    if !text.contains(['e', 'E'])
        && let Ok(number) = Decimal::from_str_exact(text)
    {
        return Some(number);
    }
    let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
    let negative = mantissa.starts_with('-');
    let mantissa = mantissa.strip_prefix('-').unwrap_or(mantissa);
    let (whole, fractional) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fractional.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let digits = whole.bytes().chain(fractional.bytes());
    // Count trailing zero digits across the decimal point before building the
    // coefficient: `10.0e-29` must normalize the same way as `1e-28`.
    let trailing = digits.clone().rev().take_while(|b| *b == b'0').count();
    let significant = whole.len() + fractional.len() - trailing;
    let mut coefficient = 0i128;
    for digit in digits.take(significant) {
        coefficient = coefficient
            .checked_mul(10)?
            .checked_add(i128::from(digit - b'0'))?;
    }
    if coefficient == 0 {
        return Some(Decimal::ZERO);
    }
    let exponent: i64 = exponent.parse().ok()?;
    let scale = (fractional.len() as i64)
        .checked_sub(exponent)?
        .checked_sub(trailing as i64)?;
    if scale > 28 {
        return None;
    }
    let scale = if scale < 0 {
        let power = u32::try_from(scale.checked_neg()?).ok()?;
        coefficient = coefficient.checked_mul(10i128.checked_pow(power)?)?;
        0
    } else {
        scale as u32
    };
    Decimal::try_from_i128_with_scale(if negative { -coefficient } else { coefficient }, scale).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_decimal_boundaries_and_scientific_notation() {
        for (source, expected) in [
            ("42.5000", "42.5"),
            ("1.25e2", "125"),
            ("1000e-3", "1"),
            ("1e-28", "0.0000000000000000000000000001"),
            ("-0e-400", "0"),
            (
                "79228162514264337593543950335",
                "79228162514264337593543950335",
            ),
            (
                "792281625142643375935439503350e-1",
                "79228162514264337593543950335",
            ),
        ] {
            assert_eq!(
                exact_decimal(source).unwrap().normalize().to_string(),
                expected,
                "{source}"
            );
        }
        for source in [
            "1e-400",
            "1e400",
            "1e-29",
            "1.1e-28",
            "79228162514264337593543950336",
            "0.12345678901234567890123456789",
        ] {
            assert!(exact_decimal(source).is_none(), "{source}");
        }
    }
}
