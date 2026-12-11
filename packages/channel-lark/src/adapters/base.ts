import { larkArgs, type LarkRunner, type LarkRunOptions } from "../cli-runner.js";

export interface BaseRecordRow {
  recordId: string;
  fields: Record<string, unknown>;
  fieldTypes: Record<string, string>;
}

interface BaseRef {
  baseToken: string;
  tableId: string;
}

interface BaseRecordPage {
  fields?: string[];
  field_id_list?: string[];
  field_type_list?: string[];
  record_id_list?: string[];
  data?: unknown[][];
  has_more?: boolean;
  next_offset?: number | string;
  items?: Array<{
    record_id?: string;
    recordId?: string;
    fields?: Record<string, unknown>;
    field_types?: Record<string, string>;
    fieldTypes?: Record<string, string>;
    [key: string]: unknown;
  }>;
}

function decodeRecords(result: BaseRecordPage): BaseRecordRow[] {
  const columns = result.fields ?? result.field_id_list ?? [];
  const types = result.field_type_list ?? [];
  const fieldTypes = Object.fromEntries(columns.flatMap((name, index) =>
    typeof types[index] === "string" ? [[name, types[index]]] : [],
  ));
  if (Array.isArray(result.items)) {
    return result.items.flatMap(({ record_id, recordId, fields, field_types, fieldTypes: itemTypes, ...cells }) => {
      const id = record_id ?? recordId;
      return id ? [{ recordId: id, fields: fields ?? cells, fieldTypes: { ...fieldTypes, ...field_types, ...itemTypes } }] : [];
    });
  }

  const ids = result.record_id_list ?? [];
  const matrix = result.data ?? [];
  if (!ids.length) return [];
  const hasShape = (rows: number, cells: number) =>
    matrix.length === rows && matrix.every((row) => Array.isArray(row) && row.length === cells);
  // The CLI uses row-major data for square matrices. Dimensions can prove column-major only for rectangular data.
  const rowMajor = hasShape(ids.length, columns.length);
  if (!rowMajor && !hasShape(columns.length, ids.length)) {
    throw new Error("Base record matrix dimensions do not match its records and fields");
  }

  return ids.map((recordId, row) => ({
    recordId,
    fields: Object.fromEntries(columns.map((name, column) =>
      [name, rowMajor ? matrix[row][column] : matrix[column][row]],
    )),
    fieldTypes: { ...fieldTypes },
  }));
}

export class LarkBaseAdapter {
  constructor(private readonly runner: Pick<LarkRunner, "runData">) {}

  async listRecords(options: BaseRef, maxPages = 50): Promise<BaseRecordRow[]> {
    const results: BaseRecordRow[] = [];
    let offset: number | undefined;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const page = await this.runner.runData<BaseRecordPage>(larkArgs(["base", "+record-list"], {
        "--base-token": options.baseToken,
        "--table-id": options.tableId,
        "--limit": 200,
        "--offset": offset,
        "--format": "json",
      }));
      const rows = decodeRecords(page ?? {});
      results.push(...rows);
      if (!page?.has_more) return results;
      const next =
        page.next_offset === undefined || page.next_offset === null || page.next_offset === ""
          ? (offset ?? 0) + rows.length
          : Number(page.next_offset);
      if (!Number.isSafeInteger(next) || next <= (offset ?? 0)) throw new Error("Invalid Lark Base record offset");
      offset = next;
    }
    return results;
  }

  upsertRecord(options: BaseRef & { recordId?: string; fields: Record<string, unknown> },
    run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["base", "+record-upsert"], {
      "--base-token": options.baseToken,
      "--table-id": options.tableId,
      "--record-id": options.recordId,
      "--json": JSON.stringify(options.fields),
    }), run);
  }
}
