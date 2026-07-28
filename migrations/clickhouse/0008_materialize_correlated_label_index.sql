-- ADD INDEX only affects new parts. Materialize existing production history.
ALTER TABLE metrics MATERIALIZE INDEX idx_label_pairs
