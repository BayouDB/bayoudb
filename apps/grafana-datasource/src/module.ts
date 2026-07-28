import { DataSourcePlugin } from "@grafana/data";

import { BayouDataSource } from "./datasource";
import { ConfigEditor, QueryEditor } from "./editors";

export const plugin = new DataSourcePlugin(BayouDataSource)
  .setConfigEditor(ConfigEditor)
  .setQueryEditor(QueryEditor);
