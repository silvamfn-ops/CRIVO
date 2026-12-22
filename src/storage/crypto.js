export async function sha256HexFromBuffer(buffer) {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalize(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .map((k) => JSON.stringify(k) + ":" + canonicalize(value[k]))
      .join(",") +
    "}"
  );
}

export async function sha256HexFromObject(obj) {
  const canonical = canonicalize(obj);
  const encoder = new TextEncoder();
  return sha256HexFromBuffer(encoder.encode(canonical));
}

export async function sha256HexFromString(text) {
  const encoder = new TextEncoder();
  const data = encoder.encode(String(text ?? ""));
  return sha256HexFromBuffer(data);
}
