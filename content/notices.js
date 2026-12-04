"use strict";

/** Bump this when the wording changes. Acceptance stores this version. */
const NOTICE_VERSION = "2026-12-04";

const TERMS_TEXT = `Manvic subscription terms

By starting this subscription you agree that:
1. The plan, price, and billing frequency shown on this page are the subscription you are taking.
2. Payment is collected on a recurring basis for as long as the subscription stays active.
3. You can view invoices and update the card used for payment in the client portal.
4. Cancelling stops future bills. Amounts already invoiced stay payable.
5. The service address or site details you enter are the location this subscription covers. Each person has their own login.`;

const POPIA_TEXT = `Protection of Personal Information Act (POPIA) notice

Manvic collects the details you enter on this form: your name, contact details, client type, and the property or service address. After you pay, the payment provider stores the card. This portal stores a payment reference, not the full card number.

We use this information to create your account, run the subscription, send invoices and receipts, and contact you about the service.

We share what is needed to take payment with the payment provider. We do not sell your personal information.

You may ask Manvic to see, correct, or delete the personal information we hold, or to object to how it is used, by contacting the portal administrator. Acceptance of this notice is stored with the version, the date, and your account.`;

module.exports = {
  NOTICE_VERSION,
  TERMS_TEXT,
  POPIA_TEXT,
  noticesPayload() {
    return {
      version: NOTICE_VERSION,
      terms: TERMS_TEXT,
      popia: POPIA_TEXT,
    };
  },
};
