import { createFileRoute } from "@tanstack/react-router";
import { ReportDetailPage } from "../../client/pages/reports";

export const Route = createFileRoute("/reports/$reportId")({ staticData: { module: "reports" }, component: ReportDetailPage });
