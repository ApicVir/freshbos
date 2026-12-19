// The list table's sort headers, Advanced Search labels, failed loads and Delete wording (#523).
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { ListTable, deleteConfirmMessage } from "./ListTable";

type Row = { id: string; name: string; amount: number };
const columns = [
  { key: "name", header: "Name", sortable: true, render: (r: Row) => r.name },
  { key: "amount", header: "Amount", sortable: true, render: (r: Row) => String(r.amount) },
  { key: "note", header: "Note", render: () => "" },
];

const render = (props: Partial<Parameters<typeof ListTable<Row>>[0]> = {}) =>
  renderToStaticMarkup(
    <ListTable<Row>
      title="All Things"
      rows={[{ id: "1", name: "Acme Inc.", amount: 5 }]}
      columns={columns}
      rowKey={(r) => r.id}
      {...props}
    />,
  );

describe("ListTable accessibility", () => {
  it("makes sortable headers buttons and marks the sorted one with aria-sort", () => {
    const html = render();
    expect(html).toMatch(
      /<th[^>]*aria-sort="descending"[^>]*><button type="button" class="th-sort th-active">Name/,
    );
    expect(html).toMatch(
      /<th[^>]*aria-sort="none"[^>]*><button type="button" class="th-sort">Amount/,
    );
    // A header that can't be sorted is plain text, with no aria-sort.
    expect(html).toMatch(/<th class=" "><span>Note<\/span><\/th>/);
  });

  it("says a failed load couldn't load, with Retry, instead of the empty state", () => {
    const html = render({ rows: [], loadError: new Error("500"), onRetry: () => {} });
    expect(html).toContain("Couldn&#x27;t load things.");
    expect(html).toContain(">Retry</button>");
    expect(html).not.toContain("No matching records found.");
  });

  it("shows the empty state when the load worked", () => {
    expect(render({ rows: [] })).toContain("No matching records found.");
  });
});

describe("deleteConfirmMessage", () => {
  it("says deleted rows can be restored when the list has a deleted view", () => {
    expect(deleteConfirmMessage(1, true)).toBe(
      "Delete this item? You can restore it from the deleted view.",
    );
    expect(deleteConfirmMessage(3, true)).toBe(
      "Delete 3 items? You can restore them from the deleted view.",
    );
    expect(deleteConfirmMessage(1, false)).toBe("Delete this item? This can't be undone.");
  });
});
