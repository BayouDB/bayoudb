import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import { DataTable } from "./data-table";

afterEach(cleanup);

test("large tables mount one bounded page and expose the complete row count", async () => {
  const user = userEvent.setup();
  const rows = Array.from({ length: 205 }, (_, index) => ({ id: String(index + 1), value: `row ${index + 1}` }));
  render(
    <DataTable
      columns={[{ accessorKey: "value", header: "Value" }]}
      rows={rows}
      getRowId={(row) => row.id}
      empty={null}
      label="Paged values"
      pageSize={100}
    />,
  );

  expect(within(screen.getByRole("table", { name: "Paged values" })).getAllByRole("row")).toHaveLength(101);
  expect(screen.getByRole("status").textContent).toBe("Rows 1–100 of 205");
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("status").textContent).toBe("Rows 101–200 of 205");
  expect(screen.getByText("row 101")).toBeTruthy();
});
