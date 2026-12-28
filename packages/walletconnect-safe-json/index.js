// @walletconnect/safe-json 1.0.2 (MIT, see LICENSE) with one change: what it parses, every message from a wallet
// included, comes out without `__proto__` keys, and text that is `__proto__` or starts with `__proto__:` reads as null.
// Everything else reads as the published version reads it.
//
// It carries the name and the version WalletConnect's packages ask for, so npm links it into node_modules where the
// published one would go, for all of them. Keep both as they are: with another version, npm fetches the published one.

const JSONStringify = (data) => JSON.stringify(data, (_, value) => (typeof value === "bigint" ? value.toString() + "n" : value));

const JSONParse = (json) => {
  const numbersBiggerThanMaxInt =
    /([\[:])?(\d{17,}|(?:[9](?:[1-9]07199254740991|0[1-9]7199254740991|00[8-9]199254740991|007[2-9]99254740991|007199[3-9]54740991|0071992[6-9]4740991|00719925[5-9]740991|007199254[8-9]40991|0071992547[5-9]0991|00719925474[1-9]991|00719925474099[2-9])))([,\}\]])/g;
  const serializedData = json.replace(numbersBiggerThanMaxInt, '$1"$2n"$3');
  return JSON.parse(serializedData, (key, value) => {
    if (key === "__proto__") return undefined;
    if (typeof value === "string" && /^__proto__(:|$)/.test(value)) return null;
    // `test` where the published version has `match`: scripts/walletconnect-json.mjs tells them apart in a build by it.
    const isCustomFormatBigInt = typeof value === "string" && /^\d+n$/.test(value);
    if (isCustomFormatBigInt) return BigInt(value.substring(0, value.length - 1));
    return value;
  });
};

export function safeJsonParse(value) {
  if (typeof value !== "string") {
    throw new Error(`Cannot safe json parse value of type ${typeof value}`);
  }
  try {
    return JSONParse(value);
  } catch {
    return value;
  }
}

export function safeJsonStringify(value) {
  return typeof value === "string" ? value : JSONStringify(value) || "";
}
