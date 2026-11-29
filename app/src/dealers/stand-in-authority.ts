// A TEST KEY FOR THE STAND-IN, NOT A SECRET. The private key below guards nothing: it signs only
// the stand-in dealer email provider's made-up SNS deliveries, in tests and local development.
// It opens no account, service or data anywhere. With DEALER_EMAIL=ses the SNS check
// (src/dealers/sns.ts) refuses this certificate by its SHA-256 fingerprint, whatever address
// serves it, and production refuses the stand-in itself, so knowing this key forges nothing.
//
// The stand-in SNS authority: one self-signed certificate and its private key, made with
// OpenSSL 3.2.3 on 2026-11-29 and valid from 2020 to 2120. The stand-in dealer email provider
// (fake.ts) signs its deliveries with this key, so that a test and local development go through
// the same check of an SNS signature as a delivery from Amazon would (src/dealers/sns.ts).
//
// It signs nothing anywhere else and opens nothing. The check takes a certificate only from the
// SNS host of our region, fetched through the fetch it is given: in production that is the
// network, where this certificate is never served, and production refuses the stand-in.

/** The stand-in authority's certificate. Its subject says it is not SNS. */
export const STAND_IN_CERT_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIC5DCCAcygAwIBAgIBATANBgkqhkiG9w0BAQsFADAjMSEwHwYDVQQDDBhBbWJh",
  "cm9uIHN0YW5kLWluIG5vdCBTTlMwIBcNMjAwMTAxMDAwMDAwWhgPMjEyMDAxMDEw",
  "MDAwMDBaMCMxITAfBgNVBAMMGEFtYmFyb24gc3RhbmQtaW4gbm90IFNOUzCCASIw",
  "DQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAJYqI3r3IIozIYYG1UlDBOpjUBTK",
  "uO2lsg4MMiAHr5O8JIpRj/mkjmINGOmSo1lyd7o87qnpEAym0Noytaa9SyijnkaH",
  "4eFPrn9jzJ07+lGoEQjF08WRrGmq9Bh0fxBz51c6U5FQvViYS5v3g2cfTp+p2UiQ",
  "2feIkBzUt+HyXnsDsePf/KMDGIY2Cxp+hL7MDzJXvPU0X5i7Mf1cKxB5Yx1JV3ac",
  "8H1/hTSUZYWY8ORckBkkKvlCy8xxrkap9s8FyxPhENOIQJf3Qz7ZLSVapZHrYQjs",
  "gbSPi6ghem90D3LcDHeVKpMjGGF9BTdEdSaV33e9tB5UMyhN0JToEaHMlQ0CAwEA",
  "AaMhMB8wHQYDVR0OBBYEFHF8WI1BnZTHTp+Kfa6RCN0tLwR+MA0GCSqGSIb3DQEB",
  "CwUAA4IBAQBqtjCXNJbNs8L4COpPnS+5NGHVLDUoL1Myli3etpW66sbPC3KhhpMQ",
  "ITPukG/P7cnjpzPGznDoplmdP2hGGTFfpmzQcLxaDAVtIxUanHAAq+u0UAD6Jxz7",
  "M1OlWlAfCVdT72vrCGNjrybUQ/zWyL3/hJVIOcQKGAYXaQ1oXgeDYnUQOr2E67nW",
  "Y3vQCSnYuTmPFM9/WjkQy8M81SWCz2nFy/KkTsgD63WrZqpZNbQOe5qeJp0Stbe1",
  "Bulaz1WhOYTqQT8hAU8IdKoeHszIOgkVto2VIgW/7sGePnWZIx5a3ZoGJz0gALhm",
  "qToERn9Cz64CE1nqRitjwLUTilHelVAt",
  "-----END CERTIFICATE-----",
].join(String.fromCharCode(10));

/** The stand-in authority's private key. A test key: it guards nothing. */
export const STAND_IN_KEY_PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCWKiN69yCKMyGG",
  "BtVJQwTqY1AUyrjtpbIODDIgB6+TvCSKUY/5pI5iDRjpkqNZcne6PO6p6RAMptDa",
  "MrWmvUsoo55Gh+HhT65/Y8ydO/pRqBEIxdPFkaxpqvQYdH8Qc+dXOlORUL1YmEub",
  "94NnH06fqdlIkNn3iJAc1Lfh8l57A7Hj3/yjAxiGNgsafoS+zA8yV7z1NF+YuzH9",
  "XCsQeWMdSVd2nPB9f4U0lGWFmPDkXJAZJCr5QsvMca5GqfbPBcsT4RDTiECX90M+",
  "2S0lWqWR62EI7IG0j4uoIXpvdA9y3Ax3lSqTIxhhfQU3RHUmld93vbQeVDMoTdCU",
  "6BGhzJUNAgMBAAECggEAAlqzxrRELtaBYowN4QGrfI9FDKZnAtbTtVOsn4LvVkYf",
  "XonL05KoZtIkv1i8teTNCr700PYl+cTNxnYAEhaqrH7wNtPfjzxEFJw4c4iispAL",
  "gFM1sEXJ6bgz7oQ5D8V5bY0tDTyyU0bD/LSDO2UqwucTUIdw22gpNkKBhYnawFv2",
  "0g0TXmTktW2VjVAabmK/KemqFeV7gcI/5CkHYlhCgHIks+qaIpBz3ktZ6RIeOvGy",
  "IZqWVTUdjZhIS7eQBzDfGdmUo/chE7ZzIqxgtXKcXmDtCf+oy0/SJVftxrVksNtK",
  "ZnlZZwXF5sivv7n4a7EbbIudeDAom6xbI8ukcQnRswKBgQDJec0w2ShEHTSvnCFb",
  "r8pd8mrKvagC5rFgSlGaqlrHYqQZasIIjNLOhDJXwEIQRkxe7IwdrUXSOGGYqTmv",
  "ynLMiJVhfm67VtsXfPh6t0YIYEj1HdfNll+w0bPGpsfaVAZsN7XPOM3Q4sD191LC",
  "37M/ZJB7ZHEPuLwkjfUTEw87lwKBgQC+zYJvPMWAfdxdI4K4kiOQcmvDXKeLGf5y",
  "DIFlk62IflC+d6kQQr9KvwcwLDsFuZzRTU1yoHZeriPLXnB3Kjh7ECvL2TSqymJY",
  "Ezis/gI5CfJLTHLPCHt7X3EJNSJ0F70FVnuaiz8/ofeZDPBKF6oqEKzoDRInVumL",
  "GhA10tEY+wKBgBnZ6AshgfojaTQzK1CRYLznMu6qoRkmMpIxVwEqZJV6waWFPjpM",
  "n2viKHd78r4V1wzC+0N/jRrpIxSseftlVY+K4ufsiha9kUUVQui0BWdju1jAKIV3",
  "ivWsIo4VrkUETQKrr0dUeYwY3DtzLYpVm7FBnQxIGf2zbWifUlfNNUInAoGBAJJA",
  "ACy3jkORNaoGoBpNmgkMS2Gx0ZKj2A8fWse7TJaFC+sS2XnnT61Bg4b/QDaBMZyU",
  "/jpQmKq2HCW0O8x7hlN977QOx3nqKzuLcDPZd2a1Iw1oic/7lnrYi1Idck0+LNq8",
  "kX3CIjbqNVkRO9XvEbWwlnhAHJwe2GCRF7/J2hClAoGAFPspRn7JThV7NR37zXB3",
  "rXNwb0Ps+wRtYebYEvztRx1ZioRymv97p+MuybRGOkGX+zysGAQ9N3XeWDIQiR3+",
  "hWDqeEBF3X9RzdqBnlV7eLh3ZNizVt7D9Xep24cawv27E+Fvq2z4xm1GyWcfaGoO",
  "OyYYN92w53eF/E/xV6djZc0=",
  "-----END PRIVATE KEY-----",
].join(String.fromCharCode(10));
