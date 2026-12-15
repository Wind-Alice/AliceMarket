/**
 * 把本地绝对路径转为 file:/// URL（正斜杠）。
 * 例：D:\foo\bar.md -> file:///D:/foo/bar.md
 */
export function toFileUrl(localPath) {
  const normalized = String(localPath).replace(/\\/g, "/");
  const encoded = normalized.replace(/[%#?()[\]<>"'`\u0000-\u0020\u007f]/g, (char) =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  );
  if (/^[A-Za-z]:/.test(encoded)) return "file:///" + encoded;
  if (encoded.startsWith("//")) return "file:" + encoded;
  return "file://" + encoded;
}

/**
 * 统一的本地文件展示格式：[文件名](file:///...) (D:\下载目录\文件名)
 * 兼容 formatLocalFileLink(localPath) 以及 formatLocalFileLink(filename, localPath) / formatLocalFileLink(localPath, filename)
 */
export function formatLocalFileLink(arg1, arg2) {
  let localPath = "";
  let filename = "";

  if (arg2 !== undefined && arg2 !== null && String(arg2).trim() !== "") {
    const hasPath1 = /[\\/]|^[a-zA-Z]:/.test(String(arg1));
    const hasPath2 = /[\\/]|^[a-zA-Z]:/.test(String(arg2));
    if (hasPath2 && !hasPath1) {
      localPath = String(arg2);
      filename = String(arg1);
    } else {
      localPath = String(arg1);
      filename = String(arg2);
    }
  } else {
    localPath = String(arg1 || "");
    filename = basename(localPath);
  }

  if (!filename) filename = basename(localPath);
  const label = filename.replace(/[\\[\]]/g, "\\$&");
  return `[${label}](${toFileUrl(localPath)}) (${localPath})`;
}

function basename(localPath) {
  const parts = String(localPath).split(/[/\\]/);
  return parts[parts.length - 1] || String(localPath);
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 用本轮实际的附件结果替换 Markdown 引用。未保存的文件只显示状态。 */
function createAttachmentLinkRewriter(attachmentAliases, unlistedAddresses) {
  const aliases = new Map(attachmentAliases);
  const embeddedAddresses = new Set();
  for (const [address, localPath] of attachmentAliases) {
    if (unlistedAddresses.has(address)) embeddedAddresses.add(address);
    if (address.startsWith("/project/")) {
      aliases.set("file://" + address, localPath);
      aliases.set("file:///" + address, localPath);
    } else if (/^https?:\/\//i.test(address)) {
      const htmlAddress = address.replace(/&/g, "&amp;");
      aliases.set(htmlAddress, localPath);
      if (/[?#]/.test(address)) {
        embeddedAddresses.add(address);
        embeddedAddresses.add(htmlAddress);
      }
      try { aliases.set(new URL(address).href, localPath); } catch {}
      try { aliases.set(decodeURI(address), localPath); } catch {}
      try {
        const encoded = encodeURIComponent(address);
        aliases.set(encoded, localPath);
        embeddedAddresses.add(encoded);
      } catch {}
    }
  }
  if (!aliases.size) return (text) => text;

  const addresses = [...aliases.keys()].sort((a, b) => b.length - a.length);
  const address = addresses.map(escapeRegex).join("|");
  const target = "(?<target>" + address + ")";
  const title = String.raw`(?<title>[ \t]+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\((?:\\.|[^)\\\r\n])*\)))?`;
  const pattern = new RegExp(
    "(?<image>!?)\\[(?<label>(?:\\\\.|[^\\[\\]\\\\\\r\\n])*)\\]\\((?:<" + target + ">|(?<plainTarget>" + address + "))" + title + "\\)" +
      "|(?<![/\\w%?#&=+-])(?:<(?<angle>" + address + ")>|`(?<code>" + address + ")`|(?<bare>" + address + ")(?![/\\w?#&=%+-]|\\.[\\w]))",
    "g",
  );

  return (text) => {
    let output = text.replace(pattern, (...args) => {
      const { image, label, target, plainTarget, title, angle, code, bare } = args.at(-1);
      const original = target ?? plainTarget ?? angle ?? code ?? bare;
      const localPath = aliases.get(original);
      const safeLabel = label && !addresses.some((alias) => label.includes(alias)) ? label : null;
      if (!localPath) {
        if (unlistedAddresses.has(original)) return `${safeLabel || ""}（附件地址已隐去）`;
        return safeLabel ? `${safeLabel}（附件未保存）` : "（附件未保存，详见附件清单）";
      }
      if (!safeLabel && !title) return formatLocalFileLink(localPath);
      const localLabel = safeLabel || basename(localPath).replace(/[\\[\]]/g, "\\$&");
      return `${image}[${localLabel}](${toFileUrl(localPath)}${title || ""}) (${localPath})`;
    });
    for (const address of embeddedAddresses) {
      // 签名地址也可能嵌在另一条链接或结构化值中。
      output = output.replaceAll(address, "（附件地址已隐去）");
    }
    return output;
  };
}

function fileListKind(node, key, value) {
  if (!Array.isArray(value)) return null;
  if (key === "presentFiles" || key === "attachments") return key;
  if (key === "session_files" || key === "sessionFiles" ||
      (key === "content" && node.type === "session_files")) return "sessionFiles";
  return null;
}

function fileMetadataAddress(node, listKind) {
  if (node.kind === "file") return node.file?.uri;
  if (listKind === "presentFiles") return node.path;
  if (listKind === "sessionFiles" && typeof node.description === "string") return node.url;
  if (listKind === "attachments") return node.uri ?? node.url;
  return null;
}

const SIGNATURE_PARAMETER = /^(?:sig|sign|signature|capability|ticket|auth(?:entication|orization)?|auth[-_]?key|(?:(?:access|download|security|auth|session|refresh|api)[-_]?)?token|x-(?:amz|goog)-(?:signature|credential|security-token)|awsaccesskeyid|googleaccessid|key-pair-id)$/i;

// 先取 Markdown 链接的完整目标，再扫描正文中没有链接语法的地址。
const LINK_ADDRESS_START = /(?<![\w:/])(?:https?:\/\/|file:\/\/\/(?=project\/)|\/project\/|https?%3a%2f%2f|file%3a%2f%2f%2f(?=project%2f)|%2fproject%2f)/gi;
const BARE_ADDRESS_END = /[\s<>"'`、。；，]/;
const MARKDOWN_ESCAPE = /\\([!-/:-@\[-`{-~])/g;

function addressEnd(text, start, { angle = false, markdown = false } = {}) {
  let depth = 0;
  let brackets = 0;
  let wideBrackets = 0;
  let cursor = start;
  for (; cursor < text.length; cursor++) {
    const char = text[cursor];
    if (markdown && char === "\\" && /[!-/:-@\[-`{-~]/.test(text[cursor + 1] ?? "")) {
      cursor++;
      continue;
    }
    if (angle) {
      if (/^[\r\n<>]$/.test(char)) break;
    } else {
      if ((markdown ? /[\s<>]/ : BARE_ADDRESS_END).test(char)) break;
      if (char === "(") depth++;
      if (char === ")" && depth-- === 0) break;
      if (!markdown && char === "[") brackets++;
      if (!markdown && char === "]" && brackets-- === 0) break;
      if (!markdown && char === "【") wideBrackets++;
      if (!markdown && char === "】" && wideBrackets-- === 0) break;
    }
  }
  return cursor;
}

export function* findLinkAddresses(text) {
  const targets = [];
  const linkStart = /(?:\[((?:\\.|[^\[\]\\\r\n])*)\]|\])\([\s]*/g;
  for (let match; (match = linkStart.exec(text));) {
    const angle = text[linkStart.lastIndex] === "<";
    const start = linkStart.lastIndex + Number(angle);
    const end = addressEnd(text, start, { angle, markdown: true });
    linkStart.lastIndex = end;
    if (start === end || angle && text[end] !== ">") continue;
    targets.push({ start, end });
    const original = text.slice(start, end);
    yield { original, address: original.replace(MARKDOWN_ESCAPE, "$1"), label: match[1] };
  }

  const bareStart = new RegExp(LINK_ADDRESS_START);
  let target = 0;
  for (let match; (match = bareStart.exec(text));) {
    const start = match.index;
    while (targets[target]?.end <= start) target++;
    if (targets[target]?.start <= start) continue;
    const angleEnd = text[start - 1] === "<" ? addressEnd(text, bareStart.lastIndex, { angle: true }) : -1;
    const autolink = text[angleEnd] === ">" && !/\s/.test(text.slice(start, angleEnd));
    const end = autolink ? angleEnd : addressEnd(text, bareStart.lastIndex);
    bareStart.lastIndex = end;
    const original = text.slice(start, end);
    const address = autolink ? original : original.replace(/[.,!?;]+$/, "");
    yield { original: address, address };
  }
}

export function normalizeAddress(address) {
  if (!/^(?:https?|file):|^\//i.test(address) && /%2f/i.test(address)) {
    try { address = decodeURIComponent(address); } catch {}
  }
  return address.replace(/&(?:amp|#38|#x26);/gi, "&");
}

function signatureParameters(address, includeLegacyNames = false) {
  try {
    return [...new URL(normalizeAddress(address), "https://attachment.invalid").searchParams]
      .filter(([name]) => SIGNATURE_PARAMETER.test(name) || includeLegacyNames && /signature|token/i.test(name));
  } catch {
    return [];
  }
}

export function hasAttachmentSignature(address) {
  return typeof address === "string" && signatureParameters(address).length > 0;
}

/** 清洗交付中的正文、来源和结构化文件元数据。 */
export function sanitizeDeliveryValue(value, { apiKey, attachmentAliases = new Map(), isSensitiveAttachmentUrl } = {}) {
  const aliases = new Map(attachmentAliases);
  const unlistedAddresses = new Set();

  function rememberSignedLinks(text) {
    if (!isSensitiveAttachmentUrl) return;
    for (const { original, address } of findLinkAddresses(text)) {
      if (aliases.has(original)) continue;
      const normalized = normalizeAddress(address);
      if (aliases.has(normalized)) {
        aliases.set(original, aliases.get(normalized));
      } else if (isSensitiveAttachmentUrl(normalized)) {
        aliases.set(original, null);
        unlistedAddresses.add(original);
      }
    }
  }

  // 正文内也可能嵌入文件元数据，只隐藏明确属于附件的地址。
  function rememberAttachmentAddresses(node, listKind = null) {
    if (typeof node === "string") {
      rememberSignedLinks(node);
    } else if (Array.isArray(node)) {
      for (const item of node) rememberAttachmentAddresses(item, listKind);
    } else if (node && typeof node === "object") {
      const uri = fileMetadataAddress(node, listKind);
      if (typeof uri === "string" && uri && !aliases.has(uri)) aliases.set(uri, null);
      for (const [key, item] of Object.entries(node)) {
        rememberSignedLinks(key);
        const childKind = listKind === "presentFiles" ? listKind : fileListKind(node, key, item);
        rememberAttachmentAddresses(item, childKind);
      }
    }
  }
  rememberAttachmentAddresses(value);

  const replaceLinks = createAttachmentLinkRewriter(aliases, unlistedAddresses);
  const secrets = new Set();
  const addSecret = (value) => {
    secrets.add(value);
    secrets.add(encodeURIComponent(value));
  };
  if (apiKey) addSecret(apiKey);
  for (const address of aliases.keys()) {
    if (!address.includes("?") && !/%3f/i.test(address)) continue;
    for (const [, value] of signatureParameters(address, true)) {
      if (value.length >= 8) addSecret(value);
    }
  }

  function redactSecrets(text) {
    for (const secret of secrets) text = text.replaceAll(secret, "[已脱敏]");
    return text;
  }

  function sanitize(node, listKind = null) {
    if (typeof node === "string") return redactSecrets(replaceLinks(node));
    if (Array.isArray(node)) return node.map((item) => sanitize(item, listKind));
    if (node == null || typeof node !== "object") return node;

    const metadataAddress = fileMetadataAddress(node, listKind);
    const entries = Object.entries(node).filter(([key, value]) =>
      !/^(?:authorization|(?:wind[-_ ]?)?api[-_ ]?key|(?:(?:access|refresh|auth)[-_ ]?)?token)$/i.test(key) &&
        !(/^(?:uri|url|path)$/.test(key) && typeof value === "string" && value === metadataAddress),
    );
    return Object.fromEntries(entries.map(([key, value]) => {
      if (key === "file" && node.kind === "file" && value && typeof value === "object") {
        const { name, mimeType } = value;
        value = { name, mimeType };
      } else if (key === "properties" && node.componentName === "A2A.PresentFiles" && value && typeof value === "object") {
        const { presentFiles, ...properties } = value;
        value = properties;
      }
      const childKind = listKind === "presentFiles" ? listKind : fileListKind(node, key, value);
      return [redactSecrets(replaceLinks(key)), sanitize(value, childKind)];
    }));
  }

  return sanitize(value);
}

const ATTACHMENT_MIME_TYPES = new Map([
  ["text/html", "html"],
  ["application/xhtml+xml", "html"],
  ["text/csv", "csv"],
  ["application/json", "json"],
  ["application/pdf", "pdf"],
  ["application/zip", "zip"],
  ["application/x-zip-compressed", "zip"],
  ["application/x-7z-compressed", "7z"],
  ["application/vnd.rar", "rar"],
  ["application/x-rar-compressed", "rar"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["application/vnd.ms-word.document.macroenabled.12", "docm"],
  ["application/vnd.ms-excel.sheet.macroenabled.12", "xlsm"],
  ["application/vnd.ms-powerpoint.presentation.macroenabled.12", "pptm"],
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

const ZIP_EXTENSIONS = new Set([
  "zip", "docx", "xlsx", "xlsm", "pptx", "docm", "pptm", "odt", "ods", "odp",
]);

const MAGIC_BYTES = new Map([
  ["png", "89504e470d0a1a0a"],
  ["jpeg", "ffd8ff"],
  ["jpg", "ffd8ff"],
  ["rar", "526172211a07"],
  ["7z", "377abcaf271c"],
]);

function matchesAttachmentFormat(sample, format) {
  const prefix = MAGIC_BYTES.get(format);
  if (prefix) return sample.subarray(0, prefix.length / 2).toString("hex") === prefix;
  if (format === "pdf") return sample.subarray(0, 1024).includes("%PDF-");
  if (format === "gif") return /^GIF8[79]a/.test(sample.subarray(0, 6).toString("ascii"));

  const firstFour = sample.subarray(0, 4).toString("latin1");
  if (ZIP_EXTENSIONS.has(format)) return /^PK(?:\x03\x04|\x05\x06)$/.test(firstFour);
  if (format === "webp") return firstFour === "RIFF" && sample.subarray(8, 12).toString("ascii") === "WEBP";
  return true;
}

function normalizeMimeType(value) {
  return typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";
}

const KNOWN_ATTACHMENT_FORMATS = new Set([...ATTACHMENT_MIME_TYPES.values(), ...ZIP_EXTENSIONS]);
const EXTENSION_ALIASES = new Map([["jpeg", "jpg"], ["htm", "html"], ["xhtml", "html"]]);

function isJsonError(text) {
  if (!text.startsWith("{")) return false;
  try {
    const value = JSON.parse(text);
    const code = value.code;
    const hasErrorCode = (typeof code === "number" || typeof code === "string") && /^[45]\d{2}$/.test(code);
    return typeof value.error === "string" && value.error.trim() !== "" ||
      value.error !== null && typeof value.error === "object" ||
      typeof value.status === "number" && value.status >= 400 && value.status <= 599 ||
      hasErrorCode && typeof value.message === "string" ||
      value.success === false && (typeof value.message === "string" || value.code != null);
  } catch {
    return false;
  }
}

/** 检查落盘样本，识别登录页和常见二进制文件格式的错配。 */
export async function validateDownloadedAttachment({ filename, mimeType, contentType, responseUrl, sample, size }) {
  if (!size) return "响应体为空";

  const extension = /\.([^.]+)$/.exec(basename(filename))?.[1].toLowerCase();
  const filenameFormat = EXTENSION_ALIASES.get(extension) || extension;
  const declaredFormat = ATTACHMENT_MIME_TYPES.get(normalizeMimeType(mimeType));
  if (KNOWN_ATTACHMENT_FORMATS.has(filenameFormat) && declaredFormat && filenameFormat !== declaredFormat &&
      !(declaredFormat === "zip" && ZIP_EXTENSIONS.has(filenameFormat))) return "文件扩展名与声明的附件类型不符";

  const format = KNOWN_ATTACHMENT_FORMATS.has(filenameFormat) ? filenameFormat : declaredFormat;
  const isHtmlMime = (value) => ATTACHMENT_MIME_TYPES.get(value) === "html";
  const isHtmlAttachment = format === "html";
  const sampleText = sample.toString("utf8").trimStart()
    .replace(/^(?:<!--[\s\S]*?-->\s*|<\?xml[^>]*>\s*)+/i, "");
  const hasHtmlDocument = /^<(?:!doctype\s+html\b|(?:html|head|body|form)\b)/i.test(sampleText);
  const contentMime = normalizeMimeType(contentType);
  const imageFormat = contentMime.startsWith("image/") ? ATTACHMENT_MIME_TYPES.get(contentMime) : null;
  if (format === "csv" && (matchesAttachmentFormat(sample, "png") ||
      (imageFormat && matchesAttachmentFormat(sample, imageFormat)))) return "CSV 附件返回了图片内容";
  const hasHtmlFragment = isHtmlMime(contentMime) && /^<[a-z][\w:-]*(?:\s|\/?>)/i.test(sampleText);
  const recognizedHtml = hasHtmlDocument || hasHtmlFragment;
  if (recognizedHtml || isHtmlMime(contentMime)) {
    let loginRoute = false;
    try {
      loginRoute = /\/(?:login|logon|signin|sign-in)\/?$/i.test(new URL(responseUrl).pathname);
    } catch {}
    const title = /<(?:title|h1)\b[^>]*>\s*([^<]{1,120})<\/(?:title|h1)>/i.exec(sampleText)?.[1]?.trim();
    const loginTitle = /^(?:sign[ -]?in|log[ -]?in|login|logon|(?:请先|用户|账号|统一认证)?登录|登入|登陆|统一身份认证)(?:\s*[-|：:]\s*[^<>]+)?$/i.test(title);
    const loginForm = /<form\b[^>]*\baction\s*=\s*["'][^"']*\/(?:login|signin|sso)(?:[/?"'#]|$)/i.test(sampleText) ||
      /<form\b[^>]*>[\s\S]*?<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(sampleText);
    if (loginRoute || loginTitle || loginForm) return "响应是登录页";
    if (!isHtmlAttachment) return "响应为 HTML，与预期附件不符";
  }
  if (isHtmlAttachment && !recognizedHtml) return "响应内容与预期 HTML 附件不符";

  const jsonResponse = /^application\/(?:json|[^/]+\+json)$/.test(contentMime) && /^[{\[]/.test(sampleText);
  if (format === "csv" && (jsonResponse || isJsonError(sampleText))) return "CSV 附件返回了 JSON 错误响应";

  return matchesAttachmentFormat(sample, format) ? null : "响应内容与预期文件类型不符";
}
