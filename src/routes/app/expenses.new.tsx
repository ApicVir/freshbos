import { createFileRoute } from "@tanstack/react-router";
import { validateNewExpenseSearch } from "../../client/lib/expense-form";
import { ExpenseFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/expenses/new")({
  staticData: { module: "expenses" },
  validateSearch: validateNewExpenseSearch,
  component: ExpenseFormPage,
});
