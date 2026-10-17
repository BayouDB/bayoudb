package main

import (
	"os"

	"bayoudb/grafana-datasource/pkg/plugin"
	"github.com/grafana/grafana-plugin-sdk-go/backend/datasource"
)

func main() {
	if err := datasource.Manage("bayoudb-datasource", plugin.New, datasource.ManageOpts{}); err != nil {
		os.Exit(1)
	}
}
