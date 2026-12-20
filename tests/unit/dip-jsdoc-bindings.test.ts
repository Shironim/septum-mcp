import { describe, expect, test } from "bun:test";
import { extractTsBindings } from "../../src/core/architecture/dip-extractors-core.ts";

describe("JavaScript JSDoc DIP binding extraction", () => {
  test("extracts constructor @param and property @type bindings in .js classes", () => {
    const src = `export class OrderService {
  /** @type {CacheClient} */
  cache;

  /**
   * @param {OrderRepository} repo
   * @param {string} name
   */
  constructor(repo, name) {
    this.repo = repo;
    this.name = name;
  }
}
`;
    const bindings = extractTsBindings("src/order-service.js", src);
    expect(
      bindings.map((b) => `${b.owner}.${b.member}:${b.targetType}`),
    ).toEqual([
      "OrderService.cache:CacheClient",
      "OrderService.repo:OrderRepository",
    ]);
  });
});
