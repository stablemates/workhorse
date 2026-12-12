use std::borrow::Cow;
use std::collections::HashSet;

use serde_json::Value;

use super::{RpcError, MALFORMED_REQUEST};

pub(super) fn parse(body: &[u8]) -> Result<Value, RpcError> {
    let malformed = || RpcError::bad_request(MALFORMED_REQUEST);
    let mut objects: Vec<HashSet<Cow<'_, [u8]>>> = Vec::new();
    let mut position = 0;
    while let Some(&byte) = body.get(position) {
        let start = position;
        position += 1;
        match byte {
            b'{' => {
                if objects.len() >= 128 {
                    return Err(malformed());
                }
                objects.push(HashSet::new());
            }
            b'}' => {
                objects.pop();
            }
            b'"' => {
                let mut escaped = false;
                loop {
                    match body.get(position).ok_or_else(malformed)? {
                        b'"' => break,
                        b'\\' => {
                            escaped = true;
                            position += 2;
                        }
                        _ => position += 1,
                    }
                }
                let end = position;
                position += 1;
                while body.get(position).is_some_and(u8::is_ascii_whitespace) {
                    position += 1;
                }
                if body.get(position) == Some(&b':') {
                    let keys = objects.last_mut().ok_or_else(malformed)?;
                    let key = if escaped {
                        let name: String =
                            serde_json::from_slice(&body[start..=end]).map_err(|_| malformed())?;
                        Cow::Owned(name.into_bytes())
                    } else {
                        Cow::Borrowed(&body[start + 1..end])
                    };
                    if !keys.insert(key) {
                        return Err(malformed());
                    }
                }
            }
            b'0'..=b'9' => {
                while matches!(
                    body.get(position),
                    Some(b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
                ) {
                    position += 1;
                }
                if position - start > 1000 {
                    return Err(RpcError::bad_request(
                        "request body has a number longer than 1000 characters",
                    ));
                }
            }
            _ => {}
        }
    }
    serde_json::from_slice(body).map_err(|error| {
        if error.to_string().starts_with("number out of range") {
            RpcError::bad_request("request body has a number past the double range")
        } else {
            malformed()
        }
    })
}
