package main

import (
	"flag"
	"os"

	bayou "bayoudb/operator/api/v1alpha1"
	"bayoudb/operator/internal/controller"
	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/cache"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"
)

func main() {
	var namespace string
	flag.StringVar(&namespace, "watch-namespace", "", "Namespace to watch (empty watches all namespaces)")
	opts := zap.Options{}
	opts.BindFlags(flag.CommandLine)
	flag.Parse()
	ctrl.SetLogger(zap.New(zap.UseFlagOptions(&opts)))
	scheme := runtime.NewScheme()
	must(clientgoscheme.AddToScheme(scheme))
	must(bayou.AddToScheme(scheme))
	options := ctrl.Options{Scheme: scheme, LeaderElection: true, LeaderElectionID: "bayoudb-operator.bayoudb.io", HealthProbeBindAddress: ":8081", Metrics: metricsserver.Options{BindAddress: "0"}}
	options.LeaderElectionNamespace = os.Getenv("POD_NAMESPACE")
	if options.LeaderElectionNamespace == "" {
		options.LeaderElectionNamespace = namespace
	}
	if namespace != "" {
		options.Cache = cache.Options{DefaultNamespaces: map[string]cache.Config{namespace: {}}}
	}
	mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), options)
	must(err)
	reconciler := &controller.BayouClusterReconciler{Client: mgr.GetClient(), APIReader: mgr.GetAPIReader(), Scheme: scheme}
	must(reconciler.SetupWithManager(mgr))
	must(mgr.AddHealthzCheck("healthz", healthz.Ping))
	must(mgr.AddReadyzCheck("readyz", healthz.Ping))
	must(mgr.Start(ctrl.SetupSignalHandler()))
}

func must(err error) {
	if err != nil {
		ctrl.Log.Error(err, "operator failed")
		os.Exit(1)
	}
}
