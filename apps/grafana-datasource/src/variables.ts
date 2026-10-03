import { CustomVariableSupport } from "@grafana/data";
import { from } from "rxjs";
import type { BayouDataSource, BayouVariableOptions } from "./datasource";
import type { BayouVariableQuery } from "./types";
import { VariableQueryEditor } from "./variable-editor";

export class BayouVariableSupport extends CustomVariableSupport<BayouDataSource, BayouVariableQuery> {
  editor = VariableQueryEditor;
  constructor(private readonly datasource: BayouDataSource) { super(); }
  getDefaultQuery(): BayouVariableQuery { return { refId: "variable", queryType: "namespaces" }; }
  query(request: BayouVariableOptions & { targets: BayouVariableQuery[] }) {
    return from(this.datasource.metricFindQuery(request.targets[0]!, request).then((data) => ({ data })));
  }
}
