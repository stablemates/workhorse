package run.workhorse.dashboard;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.math.MathContext;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import run.workhorse.internal.Json;

/**
 * Checks a request against its {@code dashboard/v1} JSON Schema, in the subset that the contract
 * uses. Internal to the SDK; the counterpart of Ruby's {@code Dashboard::Validator}.
 */
final class Validator {
  /** A dashboard request does not match its {@code dashboard/v1} JSON Schema. */
  static final class InputValidationException extends IllegalArgumentException {
    private static final long serialVersionUID = 1L;

    InputValidationException(String message) {
      super(message);
    }
  }

  /** The message of the refusal of a number past the double range. Each dashboard host gives it. */
  static final String NUMBER_PAST_DOUBLE_RANGE = "request body has a number past the double range";

  /** The largest integer that every double up to it holds exactly. */
  private static final long MAX_SAFE_INTEGER = 1L << 53;

  private static final Map<String, @Nullable Object> SCHEMAS =
      Objects.requireNonNull(Json.object(Json.parse(V1.INPUT_SCHEMAS)));
  private static final Map<String, Pattern> PATTERNS = new ConcurrentHashMap<>();

  /**
   * The one string property with a minimum length that the reference router does not trim. Each
   * other one refuses a string of white space only.
   */
  private static final String UNTRIMMED = "idempotencyKey";

  /** The values of a filter with several values, which also reach PostgreSQL as sent. */
  private static final java.util.regex.Pattern UNTRIMMED_VALUES =
      java.util.regex.Pattern.compile("\\.(?:queues|workers|taskTypes)\\[\\d+\\]$");

  private Validator() {}

  /** The request schemas by procedure, as the core's JSON tree. */
  static Map<String, @Nullable Object> schemas() {
    return SCHEMAS;
  }

  /**
   * Checks the input of one procedure.
   *
   * @throws InputValidationException unless {@code value} satisfies the request schema
   */
  static void validate(String procedure, @Nullable Object value) {
    if (!SCHEMAS.containsKey(procedure)) {
      throw new InputValidationException("unknown dashboard procedure \"" + procedure + "\"");
    }
    Map<String, @Nullable Object> schema = Json.object(SCHEMAS.get(procedure));
    if (schema == null) {
      if (value != null) {
        throw new InputValidationException(procedure + " does not accept input");
      }
      return;
    }
    check(schema, schema, value, "$");
  }

  /**
   * The valid input of one procedure without the object keys that its request schema does not
   * declare, as the TypeScript host's schema parse drops them.
   *
   * <p>Each SQL procedure reads its input document by key. A key that the contract does not
   * declare, such as a health document in a system read, must not reach SQL. An object schema with
   * {@code additionalProperties}, such as a signal payload, is free JSON and keeps every key.
   */
  static @Nullable Object declaredOnly(String procedure, @Nullable Object value) {
    Map<String, @Nullable Object> schema = Json.object(SCHEMAS.get(procedure));
    return schema == null ? value : declared(schema, schema, value);
  }

  /**
   * The value without the keys that {@code schema} does not declare. The value is valid, because
   * {@link #validate} ran first.
   *
   * <p>Each level of the walk costs time in proportion to its own keys, so the whole walk is linear
   * in the size of the value. A schema for free JSON keeps the value as it is.
   */
  private static @Nullable Object declared(
      Map<String, @Nullable Object> schema,
      Map<String, @Nullable Object> root,
      @Nullable Object value) {
    if (schema.get("$ref") instanceof String reference) {
      Map<String, @Nullable Object> definition = definition(root, reference, "$");
      return freeJson(definition, reference) ? value : declared(definition, root, value);
    }
    if (schema.get("anyOf") instanceof List<?> branches) {
      Map<String, @Nullable Object> branch = owner(branches, root, value);
      return branch == null ? value : declared(branch, root, value);
    }
    if ("integer".equals(schema.get("type")) || "number".equals(schema.get("type"))) {
      return declaredNumber(value);
    }
    Map<String, @Nullable Object> object = Json.object(value);
    if (object != null) {
      Map<String, @Nullable Object> kept = new LinkedHashMap<>();
      Map<String, @Nullable Object> additional = Json.object(schema.get("additionalProperties"));
      if (additional != null) {
        object.forEach((name, child) -> kept.put(name, declared(additional, root, child)));
        return kept;
      }
      Map<String, @Nullable Object> properties = Json.object(schema.get("properties"));
      if (properties == null) {
        return value;
      }
      object.forEach(
          (name, child) -> {
            Map<String, @Nullable Object> property = Json.object(properties.get(name));
            if (property != null) {
              kept.put(name, declared(property, root, child));
            }
          });
      return kept;
    }
    Map<String, @Nullable Object> items = Json.object(schema.get("items"));
    if (value instanceof List<?> list && items != null) {
      List<@Nullable Object> kept = new ArrayList<>(list.size());
      for (Object item : list) {
        kept.add(declared(items, root, item));
      }
      return kept;
    }
    return value;
  }

  /**
   * Refuses a request value that holds an integer past the double range, at any depth. {@code
   * JSON.parse} in the TypeScript host reads such an integer as infinity (ADR 0132). The parser
   * keeps it as a {@code BigInteger}, and it already refuses a fraction past the double range.
   */
  static void requireDoubleRange(@Nullable Object value) {
    List<@Nullable Object> pending = new ArrayList<>();
    pending.add(value);
    while (!pending.isEmpty()) {
      Object item = pending.removeLast();
      switch (item) {
        case BigInteger number when Double.isInfinite(number.doubleValue()) ->
            throw new InputValidationException(NUMBER_PAST_DOUBLE_RANGE);
        case Map<?, ?> object -> pending.addAll(object.values());
        case List<?> list -> pending.addAll(list);
        case null, default -> {}
      }
    }
  }

  /**
   * The request value with each double written with the digits of {@code JSON.stringify}, for a
   * built-in procedure. {@code Double.toString} writes at least two digits, so it writes the
   * smallest subnormal double as {@code 4.9E-324}, and {@code JSON.stringify} writes {@code
   * 5e-324}. Both read back as the same double, but PostgreSQL stores each decimal as it is. So a
   * signal payload could get another fingerprint from this host. A double whose shortest digits are
   * one digit becomes that digit as a {@code BigDecimal}. Each other double does not change.
   */
  static @Nullable Object withScriptDigits(@Nullable Object value) {
    return switch (value) {
      case Double number -> scriptDigits(number);
      case Map<?, ?> object -> {
        Map<String, @Nullable Object> copy = new LinkedHashMap<>();
        object.forEach((name, child) -> copy.put((String) name, withScriptDigits(child)));
        yield copy;
      }
      case List<?> list -> {
        List<@Nullable Object> copy = new ArrayList<>(list.size());
        for (Object item : list) {
          copy.add(withScriptDigits(item));
        }
        yield copy;
      }
      case null, default -> value;
    };
  }

  private static Object scriptDigits(double number) {
    if (!Double.isFinite(number) || number == 0) {
      return number;
    }
    BigDecimal written = new BigDecimal(Double.toString(number));
    if (written.precision() != 2) {
      return number;
    }
    BigDecimal digit = new BigDecimal(number).round(new MathContext(1, RoundingMode.HALF_EVEN));
    return Double.parseDouble(digit.toString()) == number && digit.compareTo(written) != 0
        ? digit
        : number;
  }

  /**
   * A number of a declared field as the TypeScript host sends it to SQL. {@code JSON.stringify}
   * writes an integral double such as {@code 2.0} as {@code 2}, and a SQL function can read the
   * field as an integer. So an integral double up to 2^53 in magnitude becomes a {@code Long}. A
   * larger integer becomes its nearest double, as {@code JSON.parse} reads it. A negative zero
   * becomes 0.
   */
  private static @Nullable Object declaredNumber(@Nullable Object value) {
    return switch (value) {
      case Double number when integral(number) && Math.abs(number) <= MAX_SAFE_INTEGER ->
          number.longValue();
      case Long number when Math.abs(number) > MAX_SAFE_INTEGER -> number.doubleValue();
      case BigInteger number -> number.doubleValue();
      case null, default -> value;
    };
  }

  /** Whether a double is an integer by its value, as JSON Schema defines it. */
  private static boolean integral(double number) {
    return Double.isFinite(number) && number == Math.rint(number);
  }

  /** Whether a JSON number is an integer by its value, as JSON Schema defines it. */
  static boolean isInteger(@Nullable Object value) {
    return value instanceof Long
        || value instanceof BigInteger
        || (value instanceof Double number && integral(number));
  }

  /**
   * The first branch of an {@code anyOf} that accepts {@code value}, as in {@code anyOf}, or {@code
   * null} for none. A branch whose {@code type} cannot hold the JSON type of the value is skipped
   * without a check. When only one branch is left, it owns the valid value without a check. Thus
   * the choice does not validate the subtree again at each level.
   */
  private static @Nullable Map<String, @Nullable Object> owner(
      List<?> branches, Map<String, @Nullable Object> root, @Nullable Object value) {
    List<Map<String, @Nullable Object>> candidates = new ArrayList<>(branches.size());
    for (Object raw : branches) {
      Map<String, @Nullable Object> branch = Json.object(raw);
      if (branch != null && mayHold(branch, value)) {
        candidates.add(branch);
      }
    }
    if (candidates.size() == 1) {
      return candidates.get(0);
    }
    for (Map<String, @Nullable Object> branch : candidates) {
      try {
        check(branch, root, value, "$");
      } catch (InputValidationException rejected) {
        continue;
      }
      return branch;
    }
    return null;
  }

  /**
   * Whether the {@code type} of {@code schema} can hold the JSON type of {@code value}. It reads
   * only the top of the value. A schema with no {@code type} can hold every value.
   */
  private static boolean mayHold(Map<String, @Nullable Object> schema, @Nullable Object value) {
    if (!(schema.get("type") instanceof String type)) {
      return true;
    }
    return switch (type) {
      case "null" -> value == null;
      case "boolean" -> value instanceof Boolean;
      case "string" -> value instanceof String;
      case "integer" -> isInteger(value);
      case "number" ->
          value instanceof Long || value instanceof BigInteger || value instanceof Double;
      case "array" -> value instanceof List<?>;
      case "object" -> value instanceof Map<?, ?>;
      default -> true;
    };
  }

  /**
   * Whether {@code definition}, which {@code reference} names, is free JSON, such as {@code
   * __schema0} of a signal payload. Each branch of its {@code anyOf} is a scalar type, an array of
   * the same definition, or an object with no declared properties whose values are the same
   * definition. Such a value keeps every key.
   */
  private static boolean freeJson(Map<String, @Nullable Object> definition, String reference) {
    if (!(definition.get("anyOf") instanceof List<?> branches)) {
      return false;
    }
    for (Object raw : branches) {
      Map<String, @Nullable Object> branch = Json.object(raw);
      if (branch == null || !(branch.get("type") instanceof String type)) {
        return false;
      }
      boolean free =
          switch (type) {
            case "null", "boolean", "string", "number", "integer" -> true;
            case "array" -> refersTo(branch.get("items"), reference);
            case "object" ->
                !branch.containsKey("properties")
                    && refersTo(branch.get("additionalProperties"), reference);
            default -> false;
          };
      if (!free) {
        return false;
      }
    }
    return true;
  }

  private static boolean refersTo(@Nullable Object schema, String reference) {
    Map<String, @Nullable Object> object = Json.object(schema);
    return object != null && reference.equals(object.get("$ref"));
  }

  private static void check(
      Map<String, @Nullable Object> schema,
      Map<String, @Nullable Object> root,
      @Nullable Object value,
      String path) {
    if (schema.get("$ref") instanceof String reference) {
      Map<String, @Nullable Object> definition = definition(root, reference, path);
      // Each tree of the JSON parser is valid free JSON, so the walk stops here. Thus a deep
      // payload adds no recursion to the check.
      if (!freeJson(definition, reference)) {
        check(definition, root, value, path);
      }
      return;
    }
    if (schema.get("anyOf") instanceof List<?> branches) {
      anyOf(branches, root, value, path);
      return;
    }
    if (schema.containsKey("const") && !same(schema.get("const"), value)) {
      throw fail(path, "value must equal " + Json.write(schema.get("const")));
    }
    if (schema.get("enum") instanceof List<?> allowed
        && allowed.stream().noneMatch(item -> same(item, value))) {
      throw fail(path, "value is not in the allowed set");
    }
    if (!(schema.get("type") instanceof String type)) {
      return;
    }
    switch (type) {
      case "null" -> {
        if (value != null) {
          throw fail(path, "expected null");
        }
      }
      case "boolean" -> {
        if (!(value instanceof Boolean)) {
          throw fail(path, "expected boolean");
        }
      }
      case "string" -> string(schema, value, path);
      case "integer", "number" -> number(schema, type, value, path);
      case "array" -> array(schema, root, value, path);
      case "object" -> object(schema, root, value, path);
      default -> {}
    }
  }

  private static Map<String, @Nullable Object> definition(
      Map<String, @Nullable Object> root, String reference, String path) {
    Map<String, @Nullable Object> definitions = Json.object(root.get("$defs"));
    String name =
        reference.startsWith("#/$defs/") ? reference.substring("#/$defs/".length()) : reference;
    Map<String, @Nullable Object> found =
        definitions == null ? null : Json.object(definitions.get(name));
    if (found == null) {
      throw fail(path, "unresolved schema reference " + reference);
    }
    return found;
  }

  private static void anyOf(
      List<?> branches, Map<String, @Nullable Object> root, @Nullable Object value, String path) {
    for (Object branch : branches) {
      Map<String, @Nullable Object> schema = Json.object(branch);
      if (schema == null) {
        continue;
      }
      try {
        check(schema, root, value, path);
        return;
      } catch (InputValidationException error) {
        // Try the next branch.
      }
    }
    throw fail(path, "value does not match any allowed schema");
  }

  private static void string(
      Map<String, @Nullable Object> schema, @Nullable Object value, String path) {
    if (!(value instanceof String text)) {
      throw fail(path, "expected string");
    }
    int length = text.codePointCount(0, text.length());
    if (schema.get("minLength") instanceof Long minimum && length < minimum) {
      throw fail(path, "string is too short");
    }
    if (schema.get("minLength") instanceof Long minimum
        && minimum > 0
        && !path.endsWith("." + UNTRIMMED)
        && !UNTRIMMED_VALUES.matcher(path).find()
        && blank(text)) {
      throw fail(path, "string is too short");
    }
    if (schema.get("maxLength") instanceof Long maximum && length > maximum) {
      throw fail(path, "string is too long");
    }
    if (schema.get("pattern") instanceof String source
        && !PATTERNS.computeIfAbsent(source, EcmaPattern::compile).matcher(text).find()) {
      throw fail(path, "string does not match " + source);
    }
  }

  /**
   * Whether {@code text} holds only the white space that JavaScript's {@code String.trim} removes.
   * The reference router trims each required string before it checks the length, so a string of
   * white space only is too short.
   */
  static boolean blank(String text) {
    for (int index = 0; index < text.length(); index++) {
      char character = text.charAt(index);
      boolean space =
          switch (character) {
            case '\t', '\n', '\013', '\f', '\r', '\uFEFF', '\u2028', '\u2029' -> true;
            default -> Character.getType(character) == Character.SPACE_SEPARATOR;
          };
      if (!space) {
        return false;
      }
    }
    return true;
  }

  private static void number(
      Map<String, @Nullable Object> schema, String type, @Nullable Object value, String path) {
    BigDecimal number = decimal(value);
    if (number == null) {
      throw fail(path, "expected " + type);
    }
    if (type.equals("integer") && !isInteger(value)) {
      throw fail(path, "expected integer");
    }
    BigDecimal minimum = decimal(schema.get("minimum"));
    if (minimum != null && number.compareTo(minimum) < 0) {
      throw fail(path, "number is below minimum");
    }
    BigDecimal maximum = decimal(schema.get("maximum"));
    if (maximum != null && number.compareTo(maximum) > 0) {
      throw fail(path, "number is above maximum");
    }
  }

  private static void array(
      Map<String, @Nullable Object> schema,
      Map<String, @Nullable Object> root,
      @Nullable Object value,
      String path) {
    if (!(value instanceof List<?> items)) {
      throw fail(path, "expected array");
    }
    if (schema.get("minItems") instanceof Long minimum && items.size() < minimum) {
      throw fail(path, "array has too few items");
    }
    if (schema.get("maxItems") instanceof Long maximum && items.size() > maximum) {
      throw fail(path, "array has too many items");
    }
    Map<String, @Nullable Object> itemSchema = Json.object(schema.get("items"));
    if (itemSchema == null) {
      return;
    }
    for (int index = 0; index < items.size(); index++) {
      check(itemSchema, root, items.get(index), path + "[" + index + "]");
    }
  }

  private static void object(
      Map<String, @Nullable Object> schema,
      Map<String, @Nullable Object> root,
      @Nullable Object value,
      String path) {
    Map<String, @Nullable Object> object = Json.object(value);
    if (object == null) {
      throw fail(path, "expected object");
    }
    Map<String, @Nullable Object> properties = Json.object(schema.get("properties"));
    if (schema.get("required") instanceof List<?> required) {
      for (Object name : required) {
        if (name instanceof String key && !object.containsKey(key)) {
          throw fail(path + "." + key, "required property is missing");
        }
      }
    }
    Object additional = schema.get("additionalProperties");
    for (Map.Entry<String, @Nullable Object> entry : object.entrySet()) {
      String child = path + "." + entry.getKey();
      Map<String, @Nullable Object> property =
          properties == null ? null : Json.object(properties.get(entry.getKey()));
      Map<String, @Nullable Object> additionalSchema = Json.object(additional);
      if (property != null) {
        check(property, root, entry.getValue(), child);
      } else if (Boolean.FALSE.equals(additional)) {
        throw fail(child, "additional property is not allowed");
      } else if (additionalSchema != null) {
        check(additionalSchema, root, entry.getValue(), child);
      }
    }
  }

  /** JSON equality, where {@code 25} and {@code 25.0} are the same number. */
  private static boolean same(@Nullable Object left, @Nullable Object right) {
    BigDecimal leftNumber = decimal(left);
    BigDecimal rightNumber = decimal(right);
    if (leftNumber != null || rightNumber != null) {
      return leftNumber != null && rightNumber != null && leftNumber.compareTo(rightNumber) == 0;
    }
    return Objects.equals(left, right);
  }

  private static @Nullable BigDecimal decimal(@Nullable Object value) {
    return switch (value) {
      case Long number -> BigDecimal.valueOf(number);
      case BigInteger number -> new BigDecimal(number);
      case Double number -> BigDecimal.valueOf(number);
      case null, default -> null;
    };
  }

  private static InputValidationException fail(String path, String message) {
    return new InputValidationException(path + ": " + message);
  }
}
