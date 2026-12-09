import { describe, expect, it } from "bun:test";
import type { MinimalParamInfo } from "@chargebee/code-sample-generator/node";

import { completeDataWord, operationParams } from "../../../../lib/completion/data-keys.js";

const params: Record<string, MinimalParamInfo> = {
  first_name: { t: "str" },
  auto_collection: { t: "str", e: ["on", "off"], r: true },
  include_deleted: { t: "bool" },
  billing_address: { t: "obj", p: { line1: { t: "str" }, country: { t: "str" } } },
  coupon_ids: { t: "arr", i: { t: "str" } },
  subscription_items: { t: "arr", i: { t: "obj", p: { item_price_id: { t: "str", r: true }, quantity: { t: "int" } } } },
  email: { t: "obj", f: "S", p: { is: { t: "str" }, is_present: { t: "str", e: ["true", "false"] } } },
  many: { t: "str", e: ["a", "b", "c", "d", "e", "f", "g"] },
} as Record<string, MinimalParamInfo>;

const values = (word: string) => completeDataWord(params, word).candidates.map((c) => c.value);

describe("completeDataWord", () => {
  it("lists top-level keys with = for scalars and [ for containers, without a trailing space", () => {
    const result = completeDataWord(params, "");
    expect(result.noSpace).toBe(true);
    expect(result.candidates.map((c) => c.value)).toEqual([
      "first_name=", "auto_collection=", "include_deleted=", "billing_address[", "coupon_ids[",
      "subscription_items[", "email[", "many=",
    ]);
  });

  it("describes type, required and enum values", () => {
    const byValue = new Map(completeDataWord(params, "").candidates.map((c) => [c.value, c.description]));
    expect(byValue.get("auto_collection=")).toBe("required, on|off");
    expect(byValue.get("first_name=")).toBe("string");
    expect(byValue.get("include_deleted=")).toBe("true|false");
    expect(byValue.get("billing_address[")).toBe("object");
    expect(byValue.get("coupon_ids[")).toBe("list");
    expect(byValue.get("subscription_items[")).toBe("list of objects");
    expect(byValue.get("email[")).toBe("filter");
    expect(byValue.get("many=")).toBe("a|b|c|d|e|f|…");
  });

  it("completes nested object keys", () => {
    expect(values("billing_address[")).toEqual(["billing_address[line1]=", "billing_address[country]="]);
    expect(values("email[")).toEqual(["email[is]=", "email[is_present]="]);
  });

  it("uses Chargebee's field-first form for arrays of objects", () => {
    expect(values("subscription_items[")).toEqual(["subscription_items[item_price_id][", "subscription_items[quantity]["]);
    expect(values("subscription_items[item_price_id][")).toEqual(["subscription_items[item_price_id][0]="]);
  });

  it("indexes arrays of scalars", () => {
    expect(values("coupon_ids[")).toEqual(["coupon_ids[0]="]);
  });

  it("completes enum and boolean values after = as whole words", () => {
    const result = completeDataWord(params, "auto_collection=");
    expect(result.noSpace).toBe(false);
    expect(result.candidates.map((c) => c.value)).toEqual(["auto_collection=on", "auto_collection=off"]);
    expect(values("include_deleted=")).toEqual(["include_deleted=true", "include_deleted=false"]);
    expect(values("email[is_present]=")).toEqual(["email[is_present]=true", "email[is_present]=false"]);
  });

  it("offers nothing for free-text values, unknown keys and malformed keys", () => {
    expect(values("first_name=")).toEqual([]);
    expect(values("nope=")).toEqual([]);
    expect(values("nope[")).toEqual([]);
    expect(values("first_name[")).toEqual([]);
    expect(values("a[]=")).toEqual([]);
    expect(values("[x")).toEqual([]);
    expect(values("billing_address[nope][")).toEqual([]);
    expect(values("subscription_items[item_price_id][x][")).toEqual([]);
    expect(values("subscription_items[item_price_id][0]=")).toEqual([]);
  });

  it("walks numeric indexes into array items", () => {
    expect(values("coupon_ids[0]=")).toEqual([]);
    expect(values("subscription_items[0][")).toEqual(["subscription_items[0][item_price_id]=", "subscription_items[0][quantity]="]);
    expect(values("subscription_items[item_price_id][0][")).toEqual([]);
  });

  it("treats an array without item schema as having no children", () => {
    const bare = { list: { t: "arr" } } as Record<string, MinimalParamInfo>;
    expect(completeDataWord(bare, "list[0]=").candidates).toEqual([]);
    expect(completeDataWord(bare, "list[0][").candidates).toEqual([]);
  });
});

describe("operationParams", () => {
  it("reads a generated operation's params offline", () => {
    const create = operationParams("customer", "create");
    expect(create?.first_name?.t).toBe("str");
    expect(create?.billing_address?.t).toBe("obj");
    const list = operationParams("customer", "list");
    expect(list?.email?.t).toBe("obj");
  });

  it("returns undefined for operations without an operation id or unknown names", () => {
    expect(operationParams("customer", "add-promotional-credits")).toBeUndefined();
    expect(operationParams("customer", "nope")).toBeUndefined();
    expect(operationParams("nope", "create")).toBeUndefined();
  });

  it("merges product catalog 1 operations", () => {
    expect(operationParams("addon", "create")?.id).toBeDefined();
  });
});
