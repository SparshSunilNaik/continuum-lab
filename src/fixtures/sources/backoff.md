# Retry budgets and backoff

Retries help only for transient failures. Every retry loop needs a bound, and terminal errors such as invalid input should fail immediately instead of consuming the retry budget. Backoff spaces attempts out so a struggling dependency can recover. Recording each attempt makes retry behaviour observable after the fact.
