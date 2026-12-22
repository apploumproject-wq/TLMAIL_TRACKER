// Workers-only stub for iconv-lite.
// Express 4 imports body-parser at module load, which imports iconv-lite.
// TLMail uses its own native JSON parser, so body-parser/iconv-lite must never
// be used to decode request bodies in the Worker runtime.
export const encodingExists = (encoding) => /^utf-?8$/i.test(String(encoding));

const unsupported = () => {
  throw new Error('iconv-lite is disabled in the Cloudflare Worker; use the native JSON parser.');
};

export const decode = unsupported;
export const encode = unsupported;
export const getDecoder = unsupported;
export const getEncoder = unsupported;

export default {
  encodingExists,
  decode,
  encode,
  getDecoder,
  getEncoder,
};
