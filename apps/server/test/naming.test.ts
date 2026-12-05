import type { BaseType } from "@novi/core";
import { describe, expect, it } from "vitest";
import { humanize, inferSemanticType } from "../src/datasources/naming.ts";

describe("humanize", () => {
  it.each([
    ["created_at", "Created at"],
    ["customerID", "Customer ID"],
    ["orderId", "Order ID"],
    ["user_id", "User ID"],
    ["order_items", "Order items"],
    ["HTTPStatus", "HTTP status"],
    ["ORDER_DATE", "Order date"],
    ["ORDERS", "Orders"],
    ["product-sku", "Product SKU"],
    ["shipping.address", "Shipping address"],
    ["imageURL", "Image URL"],
    ["account_ids", "Account IDs"],
    ["address2", "Address2"],
    ["total", "Total"],
    ["__private", "Private"],
    ["Total Revenue", "Total revenue"],
    ["utm_source", "UTM source"],
  ])("%s is %s", (name, expected) => {
    expect(humanize(name)).toBe(expected);
  });
});

describe("inferSemanticType", () => {
  const infer = (
    name: string,
    baseType: BaseType,
    extra: { primaryKey?: boolean; foreignKey?: boolean } = {},
  ) =>
    inferSemanticType({
      name,
      baseType,
      primaryKey: extra.primaryKey ?? false,
      foreignKey: extra.foreignKey ?? false,
    });

  it("reads keys from the database's own keys", () => {
    expect(infer("order_id", "integer", { primaryKey: true })).toBe("key");
    expect(infer("customer_id", "integer", { foreignKey: true })).toBe("foreign-key");
    expect(infer("id", "string")).toBe("key");
    expect(infer("customer_id", "integer")).toBeNull();
  });

  it.each([
    ["email", "string", "email"],
    ["contact_email", "string", "email"],
    ["website_url", "string", "url"],
    ["homepage", "string", "url"],
    ["avatar_url", "string", "image-url"],
    ["avatar", "string", "image-url"],
    ["country", "string", "country"],
    ["country_code", "string", "country"],
    ["billing_state", "string", "region"],
    ["city", "string", "city"],
    ["zip", "string", "postal-code"],
    ["postal_code", "string", "postal-code"],
    ["first_name", "string", "name"],
    ["title", "string", "title"],
    ["status", "string", "category"],
    ["latitude", "float", "latitude"],
    ["lat", "decimal", "latitude"],
    ["lng", "float", "longitude"],
    ["longitude", "float", "longitude"],
    ["created_at", "datetime", "created-at"],
    ["createdAt", "datetime", "created-at"],
    ["date_created", "date", "created-at"],
    ["updated_at", "datetime", "updated-at"],
    ["last_modified", "datetime", "updated-at"],
    ["birth_date", "date", "birth-date"],
    ["price", "decimal", "currency"],
    ["unit_price", "decimal", "currency"],
    ["total", "float", "currency"],
    ["amount_paid", "decimal", "currency"],
    ["revenue", "integer", "currency"],
    ["discount_rate", "float", null],
    ["order_count", "integer", null],
    ["quantity", "integer", "quantity"],
    ["completion_pct", "float", "percentage"],
    ["rating", "float", "score"],
  ] as const)("%s (%s) is %s", (name, baseType, expected) => {
    expect(infer(name, baseType)).toBe(expected);
  });

  it("goes by type as well as name", () => {
    expect(infer("created_at", "string")).toBeNull();
    expect(infer("email", "integer")).toBeNull();
    expect(infer("price", "string")).toBeNull();
    expect(infer("latitude", "string")).toBeNull();
  });
});
