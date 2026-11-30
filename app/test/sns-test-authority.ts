// A TEST KEY FOR THE TESTS, NOT A SECRET. A second self-signed certificate and its private
// key, made with OpenSSL 3.2.3 on 2026-11-29 and valid from 2020 to 2120, standing in for a
// certificate SNS would serve, so a test can sign as an authority that is not the stand-in's
// (which the SNS check refuses outside the stand-in's own wiring). It guards nothing: it opens
// no account, service or data anywhere, and only test/dealers-sns.test.ts uses it.

/** The test authority's certificate. */
export const TEST_SNS_CERT_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIC8DCCAdigAwIBAgIBAjANBgkqhkiG9w0BAQsFADApMScwJQYDVQQDDB5BbWJh",
  "cm9uIHN0YW5kLWluIG90aGVyLW5vdCBTTlMwIBcNMjAwMTAxMDAwMDAwWhgPMjEy",
  "MDAxMDEwMDAwMDBaMCkxJzAlBgNVBAMMHkFtYmFyb24gc3RhbmQtaW4gb3RoZXIt",
  "bm90IFNOUzCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAMGMEs+LB9FP",
  "zqJf8thnez1SJa2w6/7bm2KHCyCJCHe5m26yI6YRckIsKNERhGB0SnGbJ5V1gAbQ",
  "eTEjWDVLuuaImSJXpxwDEO6J+MQn5K9GN7pDvke9KvlRv4qIolzSsyVfzj0e6Rrp",
  "4OxC3jrEAdZ0JPzui54HQ1ZUJRYu5rpVTMc4mopAh+UUBIJnakKjVEDUmtp6tIHF",
  "odTybb2Xgf55jeUUFVk9g1GXONwUNrYsltHKKIQ5HCk/spOrB/IBoiez+BUyO6M+",
  "ADtCp5rL7aOv6A9KCp8W5LaJfIOMP/kWq5m2YzxvAr1Fhy51xdKRNZWtjjkqAXZI",
  "Q68F5gLlVrMCAwEAAaMhMB8wHQYDVR0OBBYEFOFNLfERhPj4eMJ4f0pNxFnPAKIL",
  "MA0GCSqGSIb3DQEBCwUAA4IBAQB/EEEpH/kC2hj5pn/qVci3a8CriQcajcOkSHVH",
  "vqXNU3J2P0HzIElTJDJ1Dysr2z7Ubpuz4cq93wPnKHanpsyUB9OxI/ZLkxRpSGeD",
  "puqjKhbN1jWTi4HtpOT12XHWpTt8SD9iyiI/8Tj6/d/D0IxIjQkCLEXh94zIzja0",
  "3qljfkMj2uRpuP2a6SVLtu4mAorNKlLuBNElw7EoiPVylZROKMgsJ2TEW/5bjscB",
  "c2TYkj27Vvhr8ZE08iNZVByJ7jfYORFrrdkxQ+o2oibq1XXk9NT5CH0JBCyBo6dJ",
  "BfTYMOq95O73Try7AB6RpQmt1XUpWIHVTTqTqwchVdOo6HuX",
  "-----END CERTIFICATE-----",
].join(String.fromCharCode(10));

/** The test authority's private key. */
export const TEST_SNS_KEY_PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDBjBLPiwfRT86i",
  "X/LYZ3s9UiWtsOv+25tihwsgiQh3uZtusiOmEXJCLCjREYRgdEpxmyeVdYAG0Hkx",
  "I1g1S7rmiJkiV6ccAxDuifjEJ+SvRje6Q75HvSr5Ub+KiKJc0rMlX849Huka6eDs",
  "Qt46xAHWdCT87oueB0NWVCUWLua6VUzHOJqKQIflFASCZ2pCo1RA1JraerSBxaHU",
  "8m29l4H+eY3lFBVZPYNRlzjcFDa2LJbRyiiEORwpP7KTqwfyAaIns/gVMjujPgA7",
  "Qqeay+2jr+gPSgqfFuS2iXyDjD/5FquZtmM8bwK9RYcudcXSkTWVrY45KgF2SEOv",
  "BeYC5VazAgMBAAECggEAMisYPyLHEnrQ0Wb0gCKGn9T4vkZzTZrn8oiVmkfa4YnD",
  "X9SeB/BSwRNIOzUCrqvGFh+FCaks19dW6qVCOoJYPmRe6Td2Mf0bePFbgaDjlokp",
  "bcccfeTrTDfj4clb6JqW5BOq1k36V0cTTbphdzMSVN/DLKq6lupECo8CE/dxSA/b",
  "r4IG5URv+5vVBQ37nZdH53vqifj5j0PatEmJj4fFYyqMf/1hYOpCYaIQpKlgMsDe",
  "T+zF30g+fRhvfle773cEN9dzFPAvN5B25zo0lh/bVqzJy1DG2Raxect/daIq8zK9",
  "pg6/7eVELxkndJlOPXAuPqszLsJEvZRKKgZzfJQjzQKBgQDpw3MCLCD4hSvds7UK",
  "EXcHX1obvCkEJWQM96a3nDUqhDuvBHEn09JOxpfoLe7rYFD9Pp8+ZgaD4mavO7h4",
  "KYbW806cNhN4NAljDeS7rqDFbP3HQuUsykUBbN+P83YETqPDIYOi+XYgsxoljCLw",
  "ZOQ0d5XlRYsytTgQQi36EOXMrQKBgQDT9UlWdmkz8eBw/42ps7PcmTS4+TWRZ1aa",
  "gYgNuxHPM4je+34ow5hZp3rxyghBthfdC8NlFmmLDDwFX7CkRnMgwjdd3rluWJFa",
  "ypja8PoLeZEM1jYDANakNI8LBlDcfH9y1FCHg4GQ2FnNrIeM9/k3t9Qxugn6Li0t",
  "OBrFhi283wKBgQDfmQtGNa2n6cHmw4FUyxXeoG9Rfi6Bf75uxOfcUvdr3qY0J3yR",
  "CwTsQvuEo4MX874kLiUmC3MJ7aIo1WgC0D3hF0PHGdaPsL6V1/FFMKkpjrJEShFq",
  "QWO2FEzXpZnqTspH2KPQXOuIJajJ53x4ExlRsl1Xu6iE7WBd9N+DhWw51QKBgQC6",
  "4Ir2lpQO3nVaa5bFRtGP7+xSIjceqhPrScVhBcyf+Pn2T5pd6oYKleWKBOzesuO7",
  "WsG+ANKxa+oHeuTNEegzu8kBFHw9VA1kFThL4Sc0ssw2my8n2rdkM4ri14C3xXTB",
  "E3yk3keAI6CZ/EHPAltSyttltHdTgx8FvW+tM65j1QKBgFm/jqDR4ickNiKHyOhH",
  "+QcX0eefiN65bJAJ6hJlcdVc7UmqsrNL/DsdAVJcLMomj5pUHQrAa4prd+TuAY6T",
  "ZjnmFQgE6JgQdY2EqjAqCbaYCbOZvQw8nJkxmZhas8acfR3kzXBOhmvvH/WP+W+F",
  "nWQeFR4qH6/il0b6bGQf9iku",
  "-----END PRIVATE KEY-----",
].join(String.fromCharCode(10));
