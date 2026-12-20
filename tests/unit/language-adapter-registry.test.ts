import { describe, expect, test } from "bun:test";
import {
  LANGUAGE_ADAPTERS,
  getLanguageAdapter,
} from "../../src/languages/registry.ts";
import { getOperationCapabilities } from "../../src/core/parser/language-registry.ts";

describe("LanguageAdapter registry and capability SSOT", () => {
  test("resolves all supported language adapters with blade.php precedence over .php", () => {
    expect(LANGUAGE_ADAPTERS.length).toBeGreaterThanOrEqual(11);
    expect(getLanguageAdapter("resources/views/home.blade.php")?.id).toBe(
      "blade",
    );
    expect(getLanguageAdapter("app/Services/OrderService.php")?.id).toBe("php");
    expect(getLanguageAdapter("src/app.ts")?.id).toBe("typescript");
    expect(getLanguageAdapter("src/app.js")?.id).toBe("javascript");
    expect(getLanguageAdapter("pkg/http/client.go")?.id).toBe("go");
    expect(getLanguageAdapter("app/main.py")?.id).toBe("python");
    expect(getLanguageAdapter("src/lib.rs")?.id).toBe("rust");
    expect(getLanguageAdapter("src/Main.java")?.id).toBe("java");
    expect(getLanguageAdapter("src/Program.cs")?.id).toBe("csharp");
    expect(getLanguageAdapter("app/models/user.rb")?.id).toBe("ruby");
    expect(getLanguageAdapter("src/App.vue")?.id).toBe("frontend");
  });

  test("encapsulates Go test-file and RoundTripper rules inside go adapter", () => {
    const go = getLanguageAdapter("pkg/http/client.go");
    expect(go?.isTestFile?.("pkg/http/client_test.go")).toBe(true);
    expect(go?.isTestFile?.("pkg/http/client.go")).toBe(false);
    expect(go?.isExemptTransportLeak?.("RoundTrip", "pkg/http/client.go")).toBe(
      true,
    );
    expect(
      go?.isExemptTransportLeak?.("HandleRequest", "pkg/http/client.go"),
    ).toBe(false);
  });

  test("derives deep_context capability from adapter registry without core extension regex", () => {
    for (const file of [
      "src/service.ts",
      "pkg/http/client.go",
      "app/main.py",
      "app/Service.php",
      "src/lib.rs",
      "src/Main.java",
      "src/Program.cs",
    ]) {
      expect(getOperationCapabilities(file).deep_context).toBe(
        "bounded_references",
      );
    }
    expect(getOperationCapabilities("src/service.js").deep_context).toBe(
      "unsupported",
    );
    expect(getOperationCapabilities("home.blade.php").deep_context).toBe(
      "unsupported",
    );
  });

  test("exposes extractDipBindings on typed/JSDoc adapters and interface detection hooks", () => {
    for (const file of [
      "a.ts",
      "a.js",
      "a.go",
      "a.py",
      "a.rs",
      "a.java",
      "a.cs",
      "a.php",
    ]) {
      expect(typeof getLanguageAdapter(file)?.extractDipBindings).toBe(
        "function",
      );
    }
    expect(getLanguageAdapter("a.rb")?.extractDipBindings).toBeUndefined();
    const py = getLanguageAdapter("app/ports.py");
    expect(py?.isInterfaceSymbol?.("class", "class Repo(Protocol):")).toBe(
      true,
    );
    expect(py?.isInterfaceSymbol?.("class", "class Base(ABC):")).toBe(true);
    expect(py?.isInterfaceSymbol?.("class", "class Impl(Base):")).toBe(false);
    const rs = getLanguageAdapter("src/ports.rs");
    expect(rs?.isInterfaceSymbol?.("trait", "pub trait Store")).toBe(true);
    expect(rs?.isInterfaceSymbol?.("struct", "pub struct SqlStore")).toBe(
      false,
    );
    const tsAdapter = getLanguageAdapter("src/ports.ts");
    expect(
      tsAdapter?.isInterfaceSymbol?.("interface", "export interface Repo"),
    ).toBe(true);
    expect(
      tsAdapter?.isInterfaceSymbol?.(
        "type",
        "export type Repo = { find(): void }",
      ),
    ).toBe(true);
    expect(
      tsAdapter?.isInterfaceSymbol?.("type", "export type Id = string"),
    ).toBe(false);
  });

  test("derives import_resolution, dip_analysis, and contract_encapsulation from LanguageAdapter SSOT", () => {
    for (const file of [
      "a.ts",
      "a.go",
      "a.py",
      "a.rs",
      "a.java",
      "a.cs",
      "a.php",
    ]) {
      const caps = getOperationCapabilities(file);
      expect(caps.import_resolution).toBe("partial");
      expect(caps.architecture_audit.dip_analysis).toBe("ast_bindings");
      expect(caps.architecture_audit.contract_encapsulation).toBe("partial");
    }
    const js = getOperationCapabilities("a.js");
    expect(js.import_resolution).toBe("partial");
    expect(js.architecture_audit.dip_analysis).toBe("ast_bindings");
    expect(js.architecture_audit.contract_encapsulation).toBe("import_only");
    for (const file of ["a.rb", "a.vue"]) {
      const caps = getOperationCapabilities(file);
      expect(caps.import_resolution).toBe("partial");
      expect(caps.architecture_audit.dip_analysis).toBe("unsupported");
      expect(caps.architecture_audit.contract_encapsulation).toBe(
        "import_only",
      );
    }
    const blade = getOperationCapabilities("home.blade.php");
    expect(blade.import_resolution).toBe("unsupported");
    expect(blade.architecture_audit.dip_analysis).toBe("unsupported");
    expect(blade.architecture_audit.contract_encapsulation).toBe("unsupported");
  });

  test("encapsulates Rust test-file conventions inside rust adapter", () => {
    const rust = getLanguageAdapter("src/lib.rs");
    expect(rust?.isTestFile?.("tests/integration.rs")).toBe(true);
    expect(rust?.isTestFile?.("src/parser_test.rs")).toBe(true);
    expect(rust?.isTestFile?.("src/parser_tests.rs")).toBe(true);
    expect(rust?.isTestFile?.("src/lib.rs")).toBe(false);
    expect(rust?.isTestFile?.("src/contest.rs")).toBe(false);
  });
});
