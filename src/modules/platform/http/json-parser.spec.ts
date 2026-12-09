import { describe, it, expect } from 'vitest';
import { parseAndValidateJson, JsonParsingError } from './json-parser.js';

describe('parseAndValidateJson', () => {
  it('parses valid simple JSON objects and arrays', () => {
    expect(parseAndValidateJson('{"name": "test", "count": 1}')).toEqual({
      name: 'test',
      count: 1,
    });
    expect(parseAndValidateJson('[1, 2, "three"]')).toEqual([1, 2, 'three']);
  });

  it('rejects duplicate keys in object', () => {
    expect(() =>
      parseAndValidateJson('{"field": "a", "field": "b"}'),
    ).toThrowError(JsonParsingError);

    try {
      parseAndValidateJson('{"field": "a", "field": "b"}');
    } catch (e) {
      const err = e as JsonParsingError;
      expect(err.code).toBe('MALFORMED_JSON');
      expect(err.statusCode).toBe(400);
      expect(err.message).toContain('Duplicate JSON key: "field"');
    }
  });

  it('rejects duplicate keys in nested objects', () => {
    expect(() =>
      parseAndValidateJson('{"outer": {"nested": 1, "nested": 2}}'),
    ).toThrowError(JsonParsingError);
  });

  it('allows same key name in different sibling or parent objects', () => {
    const json = '{"a": {"key": 1}, "b": {"key": 2}}';
    expect(parseAndValidateJson(json)).toEqual({
      a: { key: 1 },
      b: { key: 2 },
    });
  });

  it('handles strings with escaped quotes, braces, colons properly', () => {
    const json = '{"key1": "hello \\"world\\"", "key2": "{not an object}"}';
    expect(parseAndValidateJson(json)).toEqual({
      key1: 'hello "world"',
      key2: '{not an object}',
    });
  });

  it('enforces maximum nesting depth of 12 by default', () => {
    // 12 levels: should pass
    let nested12 = '"leaf"';
    for (let i = 0; i < 12; i++) {
      nested12 = `{"level${i}": ${nested12}}`;
    }
    expect(parseAndValidateJson(nested12)).toBeDefined();

    // 13 levels: should throw VALIDATION_FAILED / 422
    let nested13 = '"leaf"';
    for (let i = 0; i < 13; i++) {
      nested13 = `{"level${i}": ${nested13}}`;
    }
    expect(() => parseAndValidateJson(nested13)).toThrowError(JsonParsingError);

    try {
      parseAndValidateJson(nested13);
    } catch (e) {
      const err = e as JsonParsingError;
      expect(err.code).toBe('VALIDATION_FAILED');
      expect(err.statusCode).toBe(422);
      expect(err.message).toContain('nesting depth');
    }
  });

  it('rejects empty or whitespace-only bodies with 400 MALFORMED_JSON', () => {
    expect(() => parseAndValidateJson('')).toThrowError(JsonParsingError);
    expect(() => parseAndValidateJson('   \n  ')).toThrowError(
      JsonParsingError,
    );
  });

  it('rejects malformed syntax with 400 MALFORMED_JSON', () => {
    expect(() => parseAndValidateJson('{invalid')).toThrowError(
      JsonParsingError,
    );
  });
});
