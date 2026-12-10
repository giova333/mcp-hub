/** ISO 4217 numeric codes seen in monobank data. */
const CURRENCIES: Record<number, string> = {
  980: "UAH", 840: "USD", 978: "EUR", 985: "PLN", 826: "GBP", 203: "CZK", 756: "CHF",
  348: "HUF", 946: "RON", 975: "BGN", 208: "DKK", 752: "SEK", 578: "NOK", 124: "CAD",
  36: "AUD", 392: "JPY", 156: "CNY", 949: "TRY", 981: "GEL", 51: "AMD", 498: "MDL",
  398: "KZT", 933: "BYN", 784: "AED", 376: "ILS", 191: "HRK", 941: "RSD", 818: "EGP",
  764: "THB", 704: "VND", 360: "IDR", 458: "MYR", 702: "SGD", 344: "HKD", 410: "KRW",
  356: "INR", 554: "NZD", 484: "MXN", 986: "BRL", 32: "ARS", 710: "ZAR", 944: "AZN",
};

export function currencyName(code: number | undefined | null): string {
  if (code == null) return "?";
  return CURRENCIES[code] ?? String(code);
}

export function currencyCodeOf(name: string): number | undefined {
  const upper = name.trim().toUpperCase();
  for (const [code, n] of Object.entries(CURRENCIES)) if (n === upper) return Number(code);
  return undefined;
}

/** Amounts arrive in minor units (kopiyky, cents). */
export function toUnits(minor: number | null | undefined): number | null {
  return minor == null ? null : Math.round(minor) / 100;
}

/** Rough spending category from a merchant category code (MCC). */
export function mccCategory(mcc: number | null | undefined): string {
  if (mcc == null) return "other";
  const m = mcc;
  const inRange = (a: number, b: number) => m >= a && m <= b;
  if ([5411, 5412, 5422, 5441, 5451, 5462, 5499].includes(m)) return "groceries";
  if ([5812, 5813].includes(m)) return "restaurants & bars";
  if (m === 5814) return "fast food & cafes";
  if ([4111, 4112, 4131, 4784, 4789, 7523].includes(m)) return "public transport & parking";
  if (m === 4121) return "taxi";
  if ([5541, 5542, 5983, 5172].includes(m)) return "fuel";
  if ([5511, 5521, 5531, 5532, 5533, 7531, 7534, 7535, 7538, 7542, 7549].includes(m)) return "car";
  if (inRange(3000, 3350) || m === 4511 || m === 4582) return "flights";
  if (inRange(3351, 3500) || m === 7512 || m === 7513 || m === 7519) return "car rental";
  if (inRange(3501, 3999) || m === 7011 || m === 7012 || m === 7032 || m === 7033) return "hotels & stays";
  if (m === 4722 || m === 4723 || m === 4411) return "travel agencies & cruises";
  if ([5912, 5122].includes(m)) return "pharmacy";
  if (inRange(8011, 8099) || m === 8062 || m === 8071) return "health & medical";
  if ([5977, 7230, 7297, 7298].includes(m)) return "beauty & cosmetics";
  if ([5611, 5621, 5631, 5641, 5651, 5655, 5661, 5681, 5691, 5697, 5698, 5699, 5137, 5139].includes(m)) return "clothing & shoes";
  if ([5732, 5734, 5045, 5946, 5065, 5722].includes(m)) return "electronics";
  if ([5815, 5816, 5817, 5818, 5968, 4899].includes(m)) return "digital goods & subscriptions";
  if ([4812, 4814, 4816].includes(m)) return "mobile & internet";
  if (m === 4900) return "utilities";
  if ([5200, 5211, 5231, 5251, 5261, 5712, 5713, 5714, 5718, 5719, 5039, 5198, 1520, 1711, 1731, 1740, 1750, 1761, 1771, 1799].includes(m)) return "home & repair";
  if ([5311, 5331, 5399, 5300, 5310].includes(m)) return "department & discount stores";
  if ([5964, 5965, 5966, 5967, 5969].includes(m)) return "online & mail-order shopping";
  if ([5941, 7941, 7997, 7992, 7999, 7911].includes(m)) return "sport & fitness";
  if ([7832, 7922, 7929, 7991, 7996, 7998, 7994, 5735, 5942, 5994].includes(m)) return "entertainment & books";
  if (inRange(8211, 8299) || m === 8351) return "education";
  if ([5995, 742].includes(m)) return "pets";
  if ([5992, 5193].includes(m)) return "flowers";
  if ([5947, 5945, 5944, 5948, 5949, 5970, 5971, 5972, 5973].includes(m)) return "gifts, toys & hobbies";
  if ([4829, 6012, 6538, 6540, 6536, 6537].includes(m)) return "transfers & top-ups";
  if ([6010, 6011].includes(m)) return "cash";
  if ([6300, 6381, 6399, 5960].includes(m)) return "insurance";
  if ([9311, 9222, 9223, 9399, 9402, 9211].includes(m)) return "taxes & government";
  if ([8398, 8641, 8651, 8661, 8699].includes(m)) return "charity & organisations";
  if ([4215, 4214].includes(m)) return "delivery & courier";
  if (m === 5993) return "tobacco";
  if (m === 5921) return "alcohol";
  return "other";
}
