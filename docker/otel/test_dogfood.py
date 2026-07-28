import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("dogfood", pathlib.Path(__file__).with_name("dogfood.py"))
dogfood = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dogfood)


class PointConversionTest(unittest.TestCase):
    def test_only_bounded_bayou_metric_fields_are_forwarded(self):
        payload = {"resourceMetrics": [{
            "resource": {"attributes": [
                {"key": "service.name", "value": {"stringValue": "bayou-engine"}},
                {"key": "deployment.secret", "value": {"stringValue": "must-not-leak"}},
            ]},
            "scopeMetrics": [{"metrics": [{
                "name": "bayou.ingest.events.accepted",
                "sum": {"dataPoints": [{
                    "asInt": "7", "timeUnixNano": "10",
                    "attributes": [
                        {"key": "code", "value": {"stringValue": "ok"}},
                        {"key": "definition_id", "value": {"stringValue": "high-cardinality"}},
                    ],
                }]},
            }, {"name": "unrelated.metric", "gauge": {"dataPoints": [{"asDouble": 9}]}}]}],
        }]}
        self.assertEqual(dogfood.points(payload), [{
            "eventName": "bayoudb.otel.metric", "service": "bayou-engine",
            "metric_name": "bayou.ingest.events.accepted", "value": 7.0,
            "timestamp_unix_nano": "10", "code": "ok",
        }])


if __name__ == "__main__":
    unittest.main()
