import { createFileRoute } from "@tanstack/react-router";
import { ExpenseEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/expenses/$expenseId")({ staticData: { module: "expenses" }, component: ExpenseEditPage });
