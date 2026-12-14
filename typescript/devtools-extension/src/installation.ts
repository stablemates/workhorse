export async function installation() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  return new Promise<CryptoKeyPair>((resolve, reject) => {
    const open = indexedDB.open("workhorse", 1);
    open.addEventListener("upgradeneeded", () => open.result.createObjectStore("keys"));
    open.addEventListener("error", () => reject(open.error));
    open.addEventListener("success", () => {
      const database = open.result;
      const transaction = database.transaction("keys", "readwrite");
      const store = transaction.objectStore("keys");
      const read = store.get("installation");
      read.addEventListener("success", () => {
        if (!read.result) store.add(pair, "installation");
      });
      transaction.addEventListener("complete", () => resolve(read.result ?? pair));
      transaction.addEventListener("abort", () => reject(transaction.error));
      database.close();
    });
  });
}
