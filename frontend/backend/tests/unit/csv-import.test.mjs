import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { checkCsvRequest, sniffCsv, parseCsv, toPlanningEntries, CsvRejected, CSV_LIMIT_BYTES } from "../../csv-import.js"

const req = (type, name) => ({ headers: { "content-type": type, "x-file-name": name } })
const rejects = (fn, status, re) => {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof CsvRejected, e.message)
    assert.equal(e.status, status)
    if (re) assert.match(e.message, re)
    return
  }
  assert.fail("expected CsvRejected")
}

describe("checkCsvRequest", () => {
  test("accepts text/csv with a plain .csv name", () => {
    assert.equal(checkCsvRequest(req("text/csv; charset=utf-8", "plan%20week%201.csv")), "plan week 1.csv")
  })
  test("refuses other types, bad and double-extension names", () => {
    rejects(() => checkCsvRequest(req("application/json", "a.csv")), 415)
    rejects(() => checkCsvRequest({ headers: {} }), 415)
    rejects(() => checkCsvRequest(req("text/csv", "%E0%A4%A")), 400, /Invalid file name/)
    rejects(() => checkCsvRequest(req("text/csv", "a.exe.csv")), 415)
    rejects(() => checkCsvRequest(req("text/csv", "../a.csv")), 415)
    rejects(() => checkCsvRequest(req("text/csv", "a.txt")), 415)
  })
})

describe("sniffCsv", () => {
  test("decodes UTF-8 and strips the BOM", () => {
    assert.equal(sniffCsv(Buffer.from("\ufeffDate,Station\n")), "Date,Station\n")
  })
  test("refuses empty, too large, binary and foreign files", () => {
    rejects(() => sniffCsv(Buffer.alloc(0)), 400, /empty/)
    rejects(() => sniffCsv("not a buffer"), 400)
    rejects(() => sniffCsv(Buffer.alloc(CSV_LIMIT_BYTES + 1, 0x41)), 413)
    rejects(() => sniffCsv(Buffer.from("%PDF-1.7 rest")), 415, /looks like/)
    rejects(() => sniffCsv(Buffer.from("PK\x03\x04zip")), 415)
    rejects(() => sniffCsv(Buffer.from([0x44, 0xff, 0xfe, 0x41])), 415, /UTF-8/)
    rejects(() => sniffCsv(Buffer.from("Date\x00,Station")), 415, /binary/)
    rejects(() => sniffCsv(Buffer.from("Date,Station\n2026-01-01,<b>x</b>")), 415)
    rejects(() => sniffCsv(Buffer.from("Date,Station\n2026-01-01,a>b")), 415, /< or >/)
  })
})

describe("parseCsv", () => {
  test("quotes, escaped quotes, CRLF, LF, CR and blank lines", () => {
    assert.deepEqual(parseCsv('a,"b ""q"", c",d\r\n\r\ne,f\rg,h\n'), [["a", 'b "q", c', "d"], ["e", "f"], ["g", "h"]])
    assert.deepEqual(parseCsv("x,y"), [["x", "y"]])
    assert.deepEqual(parseCsv('"multi\nline",z\n'), [["multi\nline", "z"]])
  })
  test("refuses stray and unterminated quotes, too many rows", () => {
    rejects(() => parseCsv('ab"c,d\n'), 400, /stray quote/)
    rejects(() => parseCsv('"open,d\n'), 400, /Unterminated/)
    rejects(() => parseCsv("a\n".repeat(20000)), 413)
  })
})

describe("toPlanningEntries", () => {
  test("maps header aliases and defaults the shift to 1", () => {
    const { entries, errors } = toPlanningEntries([
      ["Plan Date", "Worker", "Station Name", "Shift No"],
      ["2026-12-21", "Ana", "S1", "2"],
      ["2026-12-21", "", "S2", ""],
    ])
    assert.deepEqual(errors, [])
    assert.deepEqual(entries, [
      { date: "2026-12-21", station_name: "S1", operator_name: "Ana", shift_number: 2 },
      { date: "2026-12-21", station_name: "S2", operator_name: null, shift_number: 1 },
    ])
  })
  test("collects per-row problems and skips those rows", () => {
    const long = "x".repeat(101)
    const { entries, errors } = toPlanningEntries([
      ["date", "operator", "station", "shift"],
      ["=1+1", "a", "S1", "1"],
      ["2026-02-30", "a", "S1", "1"],
      ["2026-12-21", "a", "", "1"],
      ["2026-12-21", long, "S1", "1"],
      ["2026-12-21", "a", "S1", "10"],
      ["2026-12-21", "a", "S1"],
    ])
    assert.equal(entries.length, 1)
    assert.equal(errors.length, 5)
    assert.match(errors[0], /^Line 2: cells may not start/)
    assert.match(errors[1], /YYYY-MM-DD/)
    assert.match(errors[2], /station is required/)
    assert.match(errors[3], /longer than 100/)
    assert.match(errors[4], /1-9/)
  })
  test("caps the problem list at 20", () => {
    const rows = [["date", "station"], ...Array.from({ length: 30 }, () => ["bad", "S"])]
    assert.equal(toPlanningEntries(rows).errors.length, 20)
  })
  test("refuses a missing header or data row", () => {
    rejects(() => toPlanningEntries([["date", "station"]]), 400, /header row/)
    rejects(() => toPlanningEntries([["date", "who"], ["2026-12-21", "a"]]), 400, /Missing column\(s\): station/)
  })
})
