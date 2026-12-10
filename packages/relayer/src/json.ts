/** JSON.stringify with bigints written as decimal strings, pretty-printed. */
export const JSONStringifyBigInt = (json_string: object) => {
  return JSON.stringify(json_string, (_: string, v: unknown) => typeof v === 'bigint' ? v.toString() : v, 2);
};
