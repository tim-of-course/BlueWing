use std::fmt::Write;
use std::io::Read;

/// Escapes non-ASCII text so shells decoding with any code page read the same JSON.
fn ascii_json(value: &serde_json::Value) -> String {
    let text = value.to_string();
    if text.is_ascii() {
        return text;
    }
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c.is_ascii() {
            out.push(c);
        } else {
            for unit in c.encode_utf16(&mut [0; 2]) {
                let _ = write!(out, "\\u{unit:04x}");
            }
        }
    }
    out
}

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let result = (|| {
        let input = if let Some(i) = args.iter().position(|a| a == "--stdin") {
            args.remove(i);
            let mut s = String::new();
            std::io::stdin()
                .read_to_string(&mut s)
                .map_err(|e| e.to_string())?;
            Some(s)
        } else {
            None
        };
        bluewing_native::transport::launch(args, input)
    })();
    match result {
        Ok(reply) => {
            println!("{}", ascii_json(&reply.response));
            std::process::exit(reply.exit_code.clamp(0, 255));
        }
        Err(e) => {
            println!("{}", ascii_json(&serde_json::json!({"error":e})));
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ascii_json;

    #[test]
    fn ascii_json_preserves_escaped_ascii_text() {
        let value = serde_json::json!({"text": "\"quote\"\\path\nline"});
        assert_eq!(ascii_json(&value), r#"{"text":"\"quote\"\\path\nline"}"#);
    }

    #[test]
    fn non_ascii_text_round_trips_as_ascii() {
        let value = serde_json::json!({"name":"A101 · FLOOR","angle":"-π/2","icon":"📐"});
        let text = ascii_json(&value);
        assert!(text.is_ascii());
        assert!(text.contains(r"A101 \u00b7 FLOOR"));
        assert!(text.contains(r"\ud83d\udcd0"));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&text).unwrap(),
            value
        );
    }
}
