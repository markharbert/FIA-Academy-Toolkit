---
name: Vault bulk deletion
description: Required confirmation safeguards for deleting multiple Vault entries.
---

Bulk deletion in Vault Manager must require two confirmations, including typing the word "delete".

**Why:** The user explicitly requested double confirmation with a typed word, matching the protection for individual deletions.

**How to apply:** Preserve both confirmation steps when changing the bulk-delete workflow. Selecting entries is not one of the confirmations.
