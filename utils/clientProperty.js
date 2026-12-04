"use strict";

const { safeStr } = require("./authUtils");

const CLIENT_TYPES = ["private_home", "landlord", "body_corporate", "apartment_complex"];
const SITE_TYPES = ["landlord", "body_corporate", "apartment_complex"];

function isSiteType(clientType) {
  return SITE_TYPES.includes(clientType);
}

/**
 * Property columns for a client.
 * Private home uses billing_address as the service address.
 * Landlord, body corporate, and apartment complex store site name, full address, unit, and contact role.
 * The site address is also copied to billing_address so invoices still have an address.
 */
function propertyFromBody(body, { required = false } = {}) {
  const client_type = safeStr(body?.client_type);
  const site_name = safeStr(body?.site_name);
  const property_address = safeStr(body?.property_address);
  const unit = safeStr(body?.unit);
  const contact_role = safeStr(body?.contact_role);
  let billing_address = safeStr(body?.billing_address);

  if (!client_type) {
    return { error: required ? "Choose the type of client you are" : "", columns: {} };
  }
  if (!CLIENT_TYPES.includes(client_type)) {
    return { error: "Choose a valid client type", columns: {} };
  }

  if (client_type === "private_home") {
    if (required && !billing_address) {
      return { error: "Service address is required", columns: {} };
    }
    return {
      error: "",
      columns: {
        client_type,
        site_name: "",
        property_address: "",
        unit: "",
        contact_role: "",
        ...(body?.billing_address !== undefined || required ? { billing_address } : {}),
      },
    };
  }

  if (required && !site_name) return { error: "Site name is required", columns: {} };
  if (required && !property_address) return { error: "Full address is required", columns: {} };
  if (required && !contact_role) return { error: "Your role at the site is required", columns: {} };
  if (!billing_address) billing_address = property_address;

  return {
    error: "",
    columns: {
      client_type,
      site_name,
      property_address,
      unit,
      contact_role,
      billing_address,
    },
  };
}

module.exports = {
  CLIENT_TYPES,
  SITE_TYPES,
  isSiteType,
  propertyFromBody,
};
