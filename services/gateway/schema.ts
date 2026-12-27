import { Ajv2020 } from "ajv/dist/2020.js";
import { ApiError } from "./errors.ts";

/** Turns response_format into a validator, or returns null when the caller did not ask for JSON. */
export function jsonContract(format: any): { schema: any; check: (text: string) => { value?: string; error?: string } } | null {
  if (format?.type !== "json_schema" && format?.type !== "json_object") return null;
  const schema = format.type === "json_schema" ? format.json_schema?.schema : { type: "object" };
  if (!schema || typeof schema !== "object") throw new ApiError(400, "invalid_json_schema", "response_format.json_schema.schema is required");
  let validate: any;
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
  try { const { $schema, ...rest } = schema; validate = ajv.compile(rest); }
  catch (e) { throw new ApiError(400, "invalid_json_schema", `The JSON schema does not compile: ${e.message}`); }
  return {
    schema,
    check(text) {
      const bare = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      let v: unknown;
      try { v = JSON.parse(bare); } catch (e) { return { error: `not valid JSON: ${e.message}` }; }
      return validate(v) ? { value: bare } : { error: ajv.errorsText(validate.errors, { dataVar: "answer" }) };
    },
  };
}
