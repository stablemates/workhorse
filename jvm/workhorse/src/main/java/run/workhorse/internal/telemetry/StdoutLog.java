package run.workhorse.internal.telemetry;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * The encoder and the environment reader of the standard output route of the worker records (ADR
 * 0131). The encoder is a pure function from one record to the bytes of one JSON line. The reader
 * reads {@code WORKHORSE_LOG_LEVEL} and {@code OTEL_SERVICE_NAME} from values that the caller
 * gives, so a test does not change the process environment.
 */
public final class StdoutLog {
  /** The text of an invalid {@code WORKHORSE_LOG_LEVEL}. Each SDK uses the same text. */
  public static final String LEVEL_ERROR = "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off";

  /** The {@code telemetry.sdk.language} value of the JVM SDK. */
  public static final String LANGUAGE = "java";

  /** The threshold of {@code WORKHORSE_LOG_LEVEL=off}: no record reaches it. */
  public static final int OFF = Integer.MAX_VALUE;

  // An integer outside this range has no exact text in each SDK, so the encoder drops it.
  private static final long MAX_INTEGER = (1L << 53) - 1;
  private static final BigInteger MAX_BIG = BigInteger.valueOf(MAX_INTEGER);
  private static final BigInteger MIN_BIG = BigInteger.valueOf(-MAX_INTEGER);
  private static final byte[] HEX = {
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'
  };

  /** The severity of a standard output record, with its text and its number (ADR 0131, 4.3). */
  public enum Severity {
    DEBUG(5),
    INFO(9),
    WARN(13),
    ERROR(17);

    private final int number;

    Severity(int number) {
      this.number = number;
    }

    /** The {@code severityNumber} of the record. */
    public int number() {
      return number;
    }

    /**
     * The severity of a worker record of {@code level}. The catalogue has no error event, so an
     * error level gives {@link #WARN} (ADR 0131, 4.3).
     */
    public static Severity of(System.Logger.Level level) {
      return switch (level) {
        case ALL, TRACE, DEBUG -> DEBUG;
        case INFO -> INFO;
        case WARNING, ERROR, OFF -> WARN;
      };
    }
  }

  private StdoutLog() {}

  /**
   * The lowest severity number that standard output gets for a {@code WORKHORSE_LOG_LEVEL} value,
   * or {@link #OFF}. No value and an empty value give 9 (info). The comparison ignores the case of
   * ASCII letters only.
   *
   * @throws IllegalStateException for each other value, with the message {@link #LEVEL_ERROR}
   */
  public static int threshold(@Nullable String value) {
    if (value == null || value.isEmpty()) {
      return Severity.INFO.number();
    }
    char[] lower = value.toCharArray();
    for (int index = 0; index < lower.length; index++) {
      char character = lower[index];
      if (character >= 'A' && character <= 'Z') {
        lower[index] = (char) (character + ('a' - 'A'));
      }
    }
    return switch (new String(lower)) {
      case "debug" -> Severity.DEBUG.number();
      case "info" -> Severity.INFO.number();
      case "warn" -> Severity.WARN.number();
      case "off" -> OFF;
      default -> throw new IllegalStateException(LEVEL_ERROR);
    };
  }

  /**
   * The {@code service.name} of the resource: {@code OTEL_SERVICE_NAME} as it is, or the default.
   */
  public static String serviceName(@Nullable String value) {
    return value == null || value.isEmpty() ? "unknown_service:" + LANGUAGE : value;
  }

  /**
   * The bytes of one line: the JSON object of the record and one {@code \n} (ADR 0131, section 4).
   * A later attribute key replaces an earlier one, also when its value cannot be written.
   *
   * @param epochMillis the time of the record, in milliseconds since the Unix epoch
   * @param eventName the event name, or {@code null} for a record without one
   * @param attributes the attributes in the order that the worker gives them
   * @param serviceName the {@code service.name} of the resource
   * @param language the {@code telemetry.sdk.language} of the resource, {@link #LANGUAGE} for the
   *     JVM worker
   */
  public static byte[] encode(
      long epochMillis,
      Severity severity,
      @Nullable String eventName,
      String body,
      Iterable<? extends Map.Entry<String, ? extends @Nullable Object>> attributes,
      String serviceName,
      String language) {
    Map<String, byte[]> values = new LinkedHashMap<>();
    for (Map.Entry<String, ? extends @Nullable Object> entry : attributes) {
      String key = entry.getKey();
      // The event name has its own key, so the attribute that the worker carries is dropped.
      if (key.equals("event.name")) {
        continue;
      }
      // The last occurrence of a key decides, also when its value cannot be written.
      values.remove(key);
      byte[] encoded = value(entry.getValue());
      if (encoded != null) {
        values.put(key, encoded);
      }
    }
    List<Map.Entry<String, byte[]>> sorted = new ArrayList<>(values.entrySet());
    sorted.sort(Map.Entry.comparingByKey(StdoutLog::compareCodePoints));

    Line line = new Line(256);
    String timestamp = timestamp(epochMillis);
    line.ascii("{\"timestamp\":");
    line.string(timestamp);
    line.ascii(",\"observedTimestamp\":");
    line.string(timestamp);
    line.ascii(",\"severityText\":\"").ascii(severity.name());
    line.ascii("\",\"severityNumber\":").ascii(Integer.toString(severity.number()));
    if (eventName != null) {
      line.ascii(",\"eventName\":");
      line.string(eventName);
    }
    line.ascii(",\"body\":");
    line.string(body);
    line.ascii(",\"attributes\":{");
    for (int index = 0; index < sorted.size(); index++) {
      if (index > 0) {
        line.ascii(",");
      }
      line.string(sorted.get(index).getKey());
      line.ascii(":");
      line.bytes(sorted.get(index).getValue());
    }
    line.ascii("},\"resource\":{\"service.name\":");
    line.string(serviceName);
    line.ascii(",\"telemetry.sdk.language\":");
    line.string(language);
    line.ascii("},\"scope\":{\"name\":\"workhorse\"}}\n");
    return line.toByteArray();
  }

  /**
   * Compares two strings by Unicode code point. {@link String#compareTo} compares UTF-16 code
   * units, which puts U+1F600 before U+FF61. A lone surrogate counts as its own value.
   */
  static int compareCodePoints(String left, String right) {
    int length = Math.min(left.length(), right.length());
    for (int index = 0; index < length; ) {
      int a = left.codePointAt(index);
      int b = right.codePointAt(index);
      if (a != b) {
        return Integer.compare(a, b);
      }
      index += Character.charCount(a);
    }
    return Integer.compare(left.length(), right.length());
  }

  /** {@code YYYY-MM-DDTHH:MM:SS.mmmZ} in UTC, truncated to whole milliseconds (ADR 0131, 4.2). */
  static String timestamp(long epochMillis) {
    long seconds = Math.floorDiv(epochMillis, 1000L);
    int millis = (int) Math.floorMod(epochMillis, 1000L);
    LocalDateTime time = LocalDateTime.ofEpochSecond(seconds, 0, ZoneOffset.UTC);
    return String.format(
        java.util.Locale.ROOT,
        "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
        time.getYear(),
        time.getMonthValue(),
        time.getDayOfMonth(),
        time.getHour(),
        time.getMinute(),
        time.getSecond(),
        millis);
  }

  /** The JSON text of one attribute value, or {@code null} when the value cannot be written. */
  private static byte @Nullable [] value(@Nullable Object value) {
    if (value instanceof Collection<?> collection) {
      List<byte[]> items = new ArrayList<>(collection.size());
      for (Object item : collection) {
        byte[] encoded = scalar(item);
        if (encoded == null) {
          return null;
        }
        items.add(encoded);
      }
      Line line = new Line(16);
      line.ascii("[");
      for (int index = 0; index < items.size(); index++) {
        if (index > 0) {
          line.ascii(",");
        }
        line.bytes(items.get(index));
      }
      line.ascii("]");
      return line.toByteArray();
    }
    return scalar(value);
  }

  private static byte @Nullable [] scalar(@Nullable Object value) {
    String text = scalarText(value);
    if (text != null) {
      return Line.asciiBytes(text);
    }
    if (value instanceof CharSequence || value instanceof Character || value instanceof UUID) {
      Line line = new Line(32);
      line.string(value.toString());
      return line.toByteArray();
    }
    return null;
  }

  /** The text of a number or a boolean, or {@code null} for another value. */
  private static @Nullable String scalarText(@Nullable Object value) {
    if (value instanceof Boolean flag) {
      return flag ? "true" : "false";
    }
    if (value instanceof Double || value instanceof Float) {
      double number = ((Number) value).doubleValue();
      if (!Double.isFinite(number)) {
        return null;
      }
      // Truncation toward zero. A negative zero is 0.
      double truncated = number < 0 ? Math.ceil(number) : Math.floor(number);
      if (Math.abs(truncated) > MAX_INTEGER) {
        return null;
      }
      return Long.toString((long) truncated);
    }
    if (value instanceof BigDecimal decimal) {
      return integerText(decimal.toBigInteger());
    }
    if (value instanceof BigInteger integer) {
      return integerText(integer);
    }
    if (value instanceof Long
        || value instanceof Integer
        || value instanceof Short
        || value instanceof Byte) {
      long number = ((Number) value).longValue();
      return number < -MAX_INTEGER || number > MAX_INTEGER ? null : Long.toString(number);
    }
    return null;
  }

  private static @Nullable String integerText(BigInteger integer) {
    return integer.compareTo(MIN_BIG) < 0 || integer.compareTo(MAX_BIG) > 0
        ? null
        : integer.toString();
  }

  /** A growable byte buffer that writes JSON strings with the escapes of ADR 0131, 4.6. */
  private static final class Line {
    private byte[] bytes;
    private int size;

    Line(int capacity) {
      bytes = new byte[capacity];
    }

    static byte[] asciiBytes(String text) {
      byte[] result = new byte[text.length()];
      for (int index = 0; index < result.length; index++) {
        result[index] = (byte) text.charAt(index);
      }
      return result;
    }

    Line ascii(String text) {
      ensure(text.length());
      for (int index = 0; index < text.length(); index++) {
        bytes[size++] = (byte) text.charAt(index);
      }
      return this;
    }

    void bytes(byte[] value) {
      ensure(value.length);
      System.arraycopy(value, 0, bytes, size, value.length);
      size += value.length;
    }

    /**
     * Writes {@code text} as {@code JSON.stringify} of ECMAScript writes it. A valid surrogate pair
     * is one UTF-8 character of four bytes. A lone surrogate is a lowercase {@code \\u} escape.
     * Each other character is written as UTF-8, without an escape.
     */
    void string(String text) {
      ensure(1);
      bytes[size++] = '"';
      int length = text.length();
      for (int index = 0; index < length; index++) {
        // The longest form of one character is an escape of six bytes.
        ensure(6);
        char character = text.charAt(index);
        switch (character) {
          case '"' -> escape('"');
          case '\\' -> escape('\\');
          case '\b' -> escape('b');
          case '\t' -> escape('t');
          case '\n' -> escape('n');
          case '\f' -> escape('f');
          case '\r' -> escape('r');
          default -> {
            if (character < 0x20) {
              unicodeEscape(character);
            } else if (character < 0x80) {
              bytes[size++] = (byte) character;
            } else if (character < 0x800) {
              bytes[size++] = (byte) (0xc0 | (character >> 6));
              bytes[size++] = (byte) (0x80 | (character & 0x3f));
            } else if (Character.isHighSurrogate(character)
                && index + 1 < length
                && Character.isLowSurrogate(text.charAt(index + 1))) {
              int codePoint = Character.toCodePoint(character, text.charAt(++index));
              bytes[size++] = (byte) (0xf0 | (codePoint >> 18));
              bytes[size++] = (byte) (0x80 | ((codePoint >> 12) & 0x3f));
              bytes[size++] = (byte) (0x80 | ((codePoint >> 6) & 0x3f));
              bytes[size++] = (byte) (0x80 | (codePoint & 0x3f));
            } else if (Character.isSurrogate(character)) {
              unicodeEscape(character);
            } else {
              bytes[size++] = (byte) (0xe0 | (character >> 12));
              bytes[size++] = (byte) (0x80 | ((character >> 6) & 0x3f));
              bytes[size++] = (byte) (0x80 | (character & 0x3f));
            }
          }
        }
      }
      ensure(1);
      bytes[size++] = '"';
    }

    private void escape(char character) {
      bytes[size++] = '\\';
      bytes[size++] = (byte) character;
    }

    private void unicodeEscape(char character) {
      bytes[size++] = '\\';
      bytes[size++] = 'u';
      bytes[size++] = HEX[(character >> 12) & 0xf];
      bytes[size++] = HEX[(character >> 8) & 0xf];
      bytes[size++] = HEX[(character >> 4) & 0xf];
      bytes[size++] = HEX[character & 0xf];
    }

    private void ensure(int more) {
      if (size + more > bytes.length) {
        bytes = Arrays.copyOf(bytes, Math.max(bytes.length * 2, size + more));
      }
    }

    byte[] toByteArray() {
      return Arrays.copyOf(bytes, size);
    }
  }
}
