---
'lens': patch
---

Try the reversed pair order for KuCoin and Gate.io (#643). The adapters previously built the exchange symbol only in config order, so a watched pair stored as USDC/XLM asked for a market the exchanges do not list and no price point was ever written. Both adapters now retry with base and quote swapped when the first ticker lookup returns nothing.
