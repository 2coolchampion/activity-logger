-- This database belongs exclusively to the staging fixture.
CREATE TABLE staged_text_batches (
  session_id TEXT NOT NULL,
  batch_number INTEGER NOT NULL CHECK (batch_number > 0),
  request_body TEXT NOT NULL,
  PRIMARY KEY (session_id, batch_number)
);
