// backend/csv-import.js - the only file upload BrotherEye accepts: a planning CSV.
//
// Every upload is checked the same way, on the server, before anything is parsed:
//   1. Content-Type must be exactly text/csv (anything else: 415). JSON, XML,
//      multipart, octet-stream ... are refused.
//   2. X-File-Name must be a plain name ending in .csv (no path, no double extension
//      such as report.php.csv / shell.csv.php).
//   3. Size: 1 MB at most (the body parser stops reading beyond that: 413).
//   4. Content sniffing: valid UTF-8 text, no NUL / control bytes, and none of the
//      signatures of other formats (XML, HTML, PHP, scripts, executables, archives,
//      PDF, Office files).
//   5. Structure: RFC 4180 CSV with the expected header row, at most 5,000 rows,
//      every value validated (ISO date, shift number 1-9, names <= 100 chars).
//   6. Spreadsheet formula injection: a cell starting with = + - @ or a tab / CR is
//      refused, so an export opened later in Excel cannot run anything.
// The file is never written to disk: it lives in memory for the length of the request.

const MAX_BYTES = 1024 * 1024
const MAX_ROWS = 5000
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _()-]{0,120}\.csv$/i

// Signatures of formats that are not CSV, checked on the first KB of the file
// (case-insensitive). Their presence anywhere at the start means "refuse".
const FOREIGN_SIGNATURES = [
  [/^\s*<\?xml/i, "XML"],
  [/^\s*<(!doctype|html|svg|script|body|head|iframe|object)\b/i, "HTML / SVG"],
  [/<\?(php|=)/i, "PHP"],
  [/<script\b/i, "script"],
  [/^#!/, "shell script"],
  [/^%PDF-/, "PDF"],
  [/^MZ/, "Windows executable"],
  [/^\x7fELF/, "ELF executable"],
  [/^PK\x03\x04/, "ZIP / Office document"],
  [/^\xd0\xcf\x11\xe0/, "legacy Office document"],
  [/^\x1f\x8b/, "gzip archive"],
  [/^(GIF8|\x89PNG|\xff\xd8\xff)/, "image"],
  [/^\s*[{[]/, "JSON"],
]

export class CsvRejected extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** Checks the request envelope (type, name). Throws CsvRejected. */
export function checkCsvRequest(req) {
  const type = String(req.headers["content-type"] || "")
    .split(";")[0]
    .trim()
    .toLowerCase()
  if (type !== "text/csv") throw new CsvRejected(415, "Only text/csv uploads are accepted")

  const rawName = String(req.headers["x-file-name"] || "")
  let name
  try {
    name = decodeURIComponent(rawName)
  } catch {
    throw new CsvRejected(400, "Invalid file name")
  }
  if (!FILE_NAME.test(name) || (name.match(/\./g) || []).length !== 1) {
    throw new CsvRejected(415, "The file must be a .csv file with a plain name (letters, digits, space, _ - ( ))")
  }
  return name
}

/** Decodes and sniffs the raw body. Returns the text or throws CsvRejected. */
export function sniffCsv(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new CsvRejected(400, "The file is empty")
  if (buffer.length > MAX_BYTES) throw new CsvRejected(413, "The file is larger than 1 MB")

  const head = buffer.subarray(0, 1024).toString("latin1")
  for (const [re, what] of FOREIGN_SIGNATURES) {
    if (re.test(head)) throw new CsvRejected(415, `This is not a CSV file (looks like ${what})`)
  }

  let text
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer)
  } catch {
    throw new CsvRejected(415, "The file is not UTF-8 text")
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1) // BOM from Excel
  // Text only: tab, LF, CR and printable characters.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new CsvRejected(415, "The file contains binary data")
  for (const [re, what] of FOREIGN_SIGNATURES.slice(0, 5)) {
    if (re.test(text)) throw new CsvRejected(415, `This is not a CSV file (contains ${what})`)
  }
  // A planning sheet (dates, names, shift numbers) never needs < or >. Refusing
  // them anywhere means no HTML, SVG or script fragment can ever be imported,
  // however it is spelled or split across cells.
  if (/[<>]/.test(text)) throw new CsvRejected(415, "The file contains < or >, which a planning sheet never needs")
  return text
}

/** Minimal RFC 4180 parser: commas, double-quoted fields, "" escapes, CRLF or LF. */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ""
  let quoted = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }
    if (ch === '"') {
      if (field.length > 0) throw new CsvRejected(400, `Row ${rows.length + 1}: stray quote inside a field`)
      quoted = true
    } else if (ch === ",") {
      row.push(field)
      field = ""
    } else if (ch === "\n" || ch === "\r") {
      row.push(field)
      rows.push(row)
      row = []
      field = ""
      if (ch === "\r" && text[i + 1] === "\n") i++
    } else {
      field += ch
    }
    i++
    if (rows.length > MAX_ROWS + 1) throw new CsvRejected(413, `At most ${MAX_ROWS} rows per file`)
  }
  if (quoted) throw new CsvRejected(400, "Unterminated quoted field")
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""))
}

// Accepted header names (case-insensitive) for each column.
const COLUMNS = {
  date: ["date", "plan date"],
  operator_name: ["operator name", "operator", "worker", "worker name"],
  station_name: ["station", "station name"],
  shift_number: ["shift number", "shift", "shift no"],
}
const REQUIRED = ["date", "station_name"]

const isFormula = (v) => /^[=+\-@\t\r]/.test(v)
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/**
 * Turns the parsed rows into planning entries. Throws CsvRejected for a bad
 * header; per-row problems are collected (up to 20) and the row is skipped.
 */
export function toPlanningEntries(rows) {
  if (rows.length < 2) throw new CsvRejected(400, "The file needs a header row and at least one data row")
  const header = rows[0].map((h) => h.trim().toLowerCase())
  const index = {}
  for (const [key, names] of Object.entries(COLUMNS)) {
    index[key] = header.findIndex((h) => names.includes(h))
  }
  const missing = REQUIRED.filter((k) => index[k] < 0)
  if (missing.length) {
    throw new CsvRejected(400, `Missing column(s): ${missing.map((k) => COLUMNS[k][0]).join(", ")}`)
  }

  const entries = []
  const errors = []
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r].map((c) => c.trim())
    const get = (k) => (index[k] >= 0 ? cells[index[k]] ?? "" : "")
    const line = r + 1
    const problem = (msg) => errors.length < 20 && errors.push(`Line ${line}: ${msg}`)

    if (cells.some(isFormula)) {
      problem("cells may not start with = + - @ (spreadsheet formulas are refused)")
      continue
    }
    const date = get("date")
    const station = get("station_name")
    const operator = get("operator_name")
    const shiftRaw = get("shift_number") || "1"
    if (!isRealDate(date)) {
      problem("date must be YYYY-MM-DD")
      continue
    }
    if (!station || station.length > 100) {
      problem("station is required (max 100 characters)")
      continue
    }
    if (operator.length > 100) {
      problem("operator name is longer than 100 characters")
      continue
    }
    if (!/^[1-9]$/.test(shiftRaw)) {
      problem("shift number must be 1-9")
      continue
    }
    entries.push({ date, station_name: station, operator_name: operator || null, shift_number: Number(shiftRaw) })
  }
  return { entries, errors }
}

export const CSV_LIMIT_BYTES = MAX_BYTES
