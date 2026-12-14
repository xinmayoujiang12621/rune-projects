/** 去除 ANSI SGR 转义序列。 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/**
 * 子进程输出解码：UTF-8 为主，出现替换符时按 GBK 重试（中文 Windows 控制台报错为 GBK 编码，
 * 强按 UTF-8 解码会整行变乱码方块），取替换符更少的结果。
 */
export function decodeServiceOutput(chunk: Buffer): string {
  const utf8 = chunk.toString("utf-8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    const gbk = new TextDecoder("gbk").decode(chunk);
    const utf8Bad = (utf8.match(/\uFFFD/g) ?? []).length;
    const gbkBad = (gbk.match(/\uFFFD/g) ?? []).length;
    return gbkBad < utf8Bad ? gbk : utf8;
  } catch {
    return utf8;
  }
}

export interface LineSplitter {
  (text: string): void;
  /** 输出流结束时调用：返回尚未以换行结尾的残余行（可能为空串）。 */
  flush(): string;
}

/** 按行切分流式输出；跨 chunk 被截断的行先缓存，凑齐换行再上报。 */
export function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  let carry = "";
  const push = (text: string): void => {
    const data = carry + text;
    carry = "";
    const parts = data.split(/\r?\n/);
    carry = parts.pop() ?? "";
    for (const part of parts) onLine(part);
  };
  push.flush = (): string => {
    const rest = carry;
    carry = "";
    return rest;
  };
  return push;
}
