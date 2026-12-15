---
title: "Careful With This Extended Events Filter"
description: "An Extended Events session with the wait_info event and a LIKE filter on sql_text made an ALTER PROCEDURE that takes 200 ms run for more than 7 minutes on SQL Server 2025. Here are the tests and what makes it so expensive."
pubDatetime: 2026-12-15T16:07:00Z
---

Extended Events (XE) (aka Profiler killer 😎👍) are one of the best tools we have to investigate what is happening inside SQL Server. But an XE can also hurt the environment it is supposed to help analyze. A bad filter, or a session that collects too many events, can slow down the queries that are running on the instance.

This post is about a specific case, where the impact doesn't come from a careless configuration but from a filter that looks harmless and the way SQL Server evaluates it. I tested it on SQL Server 2025 to see how bad it can get.

## Table of contents

## What Microsoft documents

Microsoft has a troubleshooting article about it, [Access violations and memory dump files](https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/backup-restore/access-violations-memory-dump-files). It describes an XE session with the `sqlos.wait_info` event and a filter like this one:

```sql
[sqlserver].[like_i_sql_unicode_string]([sqlserver].[sql_text],N'%< **Query Text** >')
```

According to the article, this configuration can cause the following problems:

- SQL Server generates access violations or a stack overflow memory dump file.
- SQL Server generates a non-yielding scheduler memory dump file.
- Queries don't return results, or you can't cancel or kill a query.

The article says the `wait_info` event is resource intensive and can slow down a query significantly. The workaround it gives is to avoid complex filter conditions together with `wait_info`.

## The test

I used SQL Server 2025 CU11 with the December 2026 security update (build 17.0.5075.4), which is the latest build on Microsoft's list at the time of writing.

For the test I used `sp_WhoIsActive`, a big procedure. I copied it to a test database called `XE_LAB`. Its definition has about 279 thousand characters, and that matters, as we'll see.

First, the baseline. The `ALTER PROCEDURE` for `sp_WhoIsActive`, with no XE running, took around 200 ms:

| Run | Duration |
| --- | -------- |
| 1   | 193 ms   |
| 2   | 210 ms   |
| 3   | 204 ms   |

Then I created an XE with only the `wait_info` event and the kind of filter the article describes, a `LIKE` on `sql_text` with the name of the procedure. This is the kind of session that someone unaware of this issue could use during a slowdown, to see the waits of one specific query by filtering on its text:

```sql
CREATE EVENT SESSION [XE_WAIT_INFO] ON SERVER
ADD EVENT sqlos.wait_info(
    ACTION(sqlserver.session_id, sqlserver.sql_text)
    WHERE ([sqlserver].[like_i_sql_unicode_string]([sqlserver].[sql_text], N'%sp_WhoIsActive%')))
ADD TARGET package0.ring_buffer;
GO

ALTER EVENT SESSION [XE_WAIT_INFO] ON SERVER STATE = START;
```

And ran the same `ALTER PROCEDURE` again. One of the worst executions took 14 seconds. While it was running, I checked the request from another session:

```sql
SELECT r.session_id, r.status, r.command, r.cpu_time, r.total_elapsed_time,
       r.wait_type, r.last_wait_type, r.blocking_session_id
FROM sys.dm_exec_requests r
WHERE r.session_id = 64;
```

| session_id | status  | command          | cpu_time | total_elapsed_time | wait_type | last_wait_type         | blocking_session_id |
| ---------- | ------- | ---------------- | -------- | ------------------ | --------- | ---------------------- | ------------------- |
| 64         | running | CREATE PROCEDURE | 12472    | 12867              | NULL      | XE_SQL_TEXT_HEAP_ALLOC | 0                   |

The first suspicion would be blocking, but there was none, and almost all the elapsed time is CPU. The session's waits tell the rest of the story:

```sql
SELECT wait_type, waiting_tasks_count, wait_time_ms, signal_wait_time_ms
FROM sys.dm_exec_session_wait_stats
WHERE session_id = 64
ORDER BY wait_time_ms DESC;
```

| wait_type              | waiting_tasks_count | wait_time_ms | signal_wait_time_ms |
| ---------------------- | ------------------- | ------------ | ------------------- |
| SOS_SCHEDULER_YIELD    | 1293                | 6350         | 374                 |
| XE_SQL_TEXT_PREDICATE  | 2680                | 6048         | 0                   |
| MEMORY_ALLOCATION_EXT  | 3100                | 205          | 0                   |
| XE_SQL_TEXT_HEAP_FREE  | 5360                | 177          | 0                   |
| PAGEIOLATCH_SH         | 36                  | 142          | 2                   |
| XE_SQL_TEXT_HEAP_ALLOC | 5361                | 21           | 0                   |

`SOS_SCHEDULER_YIELD` is at the top, and next to it there are waits with names that point straight at the XE filter, `XE_SQL_TEXT_PREDICATE`, `XE_SQL_TEXT_HEAP_ALLOC` and `XE_SQL_TEXT_HEAP_FREE`. These three don't appear in the [sys.dm_os_wait_stats documentation](https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-os-wait-stats-transact-sql), but they show up in `sys.dm_xe_map_values` on both SQL Server 2022 and 2025, so they aren't new in this version.

At least this time the command finished. But, as we'll see later, that depends a lot on the value in the filter.

## More runs, more configurations

To get a better idea, I ran the `ALTER PROCEDURE` three times with each configuration. Each run opens a new connection, and the times include the connection.

| Configuration                    | Run 1   | Run 2   | Run 3   |
| -------------------------------- | ------- | ------- | ------- |
| No XE                            | 193 ms  | 210 ms  | 204 ms  |
| `wait_info` + `LIKE`             | 4181 ms | 2781 ms | 1100 ms |
| `wait_completed` + `LIKE`        | 493 ms  | 461 ms  | 482 ms  |
| `wait_info` + `equal`            | 221 ms  | 319 ms  | 292 ms  |

With `wait_info` and the `LIKE`, the command was between 5 and 20 times slower than without the XE (and 70 times slower in the worst execution, the 14 seconds). With `wait_completed`, the impact was smaller but still more than double. The `equal_i_sql_unicode_string` filter, which is the one Microsoft suggests in the article, was close to the baseline. Just keep in mind that `equal` only matches when the whole text is exactly the value you give it, so it's not a drop-in replacement for a `LIKE` with wildcards.

I also ran the `wait_info` + `LIKE` test on SQL Server 2022 CU28, on the same machine. The result was similar, around 400 ms without the XE and between 1.3 and 2.3 seconds with it.

## When the filter doesn't match

There's a detail in all the tests above. The filter looks for `sp_WhoIsActive`, and that name shows up in the first few hundred characters of the text. So the `LIKE` probably finds it early and stops.

But think about the real scenario. You create an XE to catch a specific procedure, and the instance is full of other sessions running other code. For all of them, the filter doesn't match, and the `LIKE` has to read the whole text to be sure of that. That's why size matters so much here. And not only the size of a procedure, but of any code the filter has to evaluate, like a big ad hoc batch.

To simulate it, I changed the filter to a value that doesn't exist anywhere in the procedure:

```sql
CREATE EVENT SESSION [XE_WAIT_INFO] ON SERVER
ADD EVENT sqlos.wait_info(
    ACTION(sqlserver.session_id, sqlserver.sql_text)
    WHERE ([sqlserver].[like_i_sql_unicode_string]([sqlserver].[sql_text], N'%xyz_no_match_here%')))
ADD TARGET package0.ring_buffer;
```

Now the same `ALTER PROCEDURE` that took 200 ms without the XE ran for 4 minutes, and I stopped it. The second try, the same thing. This is what the request looked like after a little more than two minutes (this one with another value that doesn't match, `%a%b%c%d%e%f%g%zzzz%`, which behaved the same way):

| session_id | status  | command          | cpu_time | total_elapsed_time | wait_type             | last_wait_type         | blocking_session_id |
| ---------- | ------- | ---------------- | -------- | ------------------ | --------------------- | ---------------------- | ------------------- |
| 53         | running | CREATE PROCEDURE | 130089   | 130230             | XE_SQL_TEXT_PREDICATE | XE_SQL_TEXT_HEAP_ALLOC | 0                   |

I ended this one with `KILL`, and it stopped right away.

Then I let it run with no time limit, still with `%a%b%c%d%e%f%g%zzzz%`. The `ALTER PROCEDURE` finished after **7 minutes and 30 seconds**, with 427 seconds of CPU. Without the XE it uses 31 ms of CPU. These were the session's waits at the end:

| wait_type              | waiting_tasks_count | wait_time_ms | signal_wait_time_ms |
| ---------------------- | ------------------- | ------------ | ------------------- |
| XE_SQL_TEXT_PREDICATE  | 25448               | 449076       | 0                   |
| SOS_SCHEDULER_YIELD    | 12684               | 224957       | 402                 |
| MEMORY_ALLOCATION_EXT  | 5685                | 422          | 0                   |
| XE_SQL_TEXT_HEAP_FREE  | 25376               | 170          | 0                   |
| XE_SQL_TEXT_HEAP_ALLOC | 25376               | 78           | 0                   |
| PAGEIOLATCH_SH         | 37                  | 30           | 0                   |

The `XE_SQL_TEXT_PREDICATE` wait time is practically the same as the elapsed time of the request, and both it and `SOS_SCHEDULER_YIELD` kept going up during the whole execution.

## A busy instance

So far it was only `ALTER PROCEDURE`. To get closer to a real server, I created a workload with 154 sessions running at the same time, each one sending its query over and over, one execution per batch.

Most of them were quick queries, the kind an application sends thousands of times per minute:

- A lookup by primary key on a 3 million row table (40 sessions).
- A `COUNT(*)` on a small range of the same table (40 sessions).
- A single row insert (40 sessions).
- An update on a small table, so the sessions block each other (10 sessions).

And 24 sessions ran heavier queries:

- A CTE with `ROW_NUMBER` and `SUM ... OVER` on a slice of the big table.
- A self join with a derived table, a `LIKE` and a `GROUP BY`.
- A query on the catalog views with `CROSS APPLY` and a window function.
- A scan that only burns CPU, with a `LIKE` on every row.
- An aggregation into a `#temp` table, followed by a `CROSS APPLY` back to the big table.

In half of the sessions of each query, the batch started with a comment of about 250 thousand characters, so the `sql_text` would be close to the size of the procedure in the previous tests. I call these long queries. In the others, the short queries, the batch was just the query.

This is what a short query looked like, for the lookup:

```sql
SELECT val FROM dbo.LoadT WHERE id = 1 + ABS(CHECKSUM(NEWID())) % 3000000;
```

And the long query, the same lookup with the comment in front of it (cut here):

```sql
/*padding text for the extended events test padding text for the extended events test ... (about 250 thousand characters)*/
SELECT val FROM dbo.LoadT WHERE id = 1 + ABS(CHECKSUM(NEWID())) % 3000000;
```

The XE filter is the same for both. The only difference is the size of the text it has to read.

I ran it for 10 minutes without the XE, and then for another 10 minutes with the XE using the filter that doesn't match, `N'%xyz_no_match_here%'`. None of the sessions had that value in the text.

| Query                   | Without XE, short | With XE, short | Without XE, long | With XE, long |
| ----------------------- | ----------------- | -------------- | ---------------- | ------------- |
| Lookup by primary key   | 209,522           | 8,259          | 155,036          | 32            |
| `COUNT(*)` on a range   | 213,035           | 8,843          | 161,284          | 48            |
| Single row insert       | 115,240           | 9,915          | 97,994           | 27            |
| Update with blocking    | 44,543            | 1,585          | 33,437           | 10            |
| Catalog views           | 1,226             | 22             | 1,215            | 0             |
| CPU only scan           | 40                | 0              | 47               | 0             |
| Window functions        | 82                | 2              | 83               | 0             |
| Self join               | 33                | 0              | 32               | 0             |
| `#temp` + `CROSS APPLY` | 4                 | 0              | 3                | 0             |

The table shows the total executions in 10 minutes, adding up all the sessions of each query.

With the XE, the short lookups and `COUNT(*)` ran about 25 times less, the insert about 12 times less and the update about 28 times less. The long queries are where the filter hurts the most. The lookup went from 155 thousand executions to 32, and none of the long heavy queries finished a single execution.

I checked the error log and `sys.dm_server_memory_dumps` after every test. No access violation, no non-yielding scheduler, no dump.

## Why it happens

In a conversation with Microsoft support about this behavior, they explained that while a `wait_info` or `wait_completed` event is being processed, the thread doing the work yields the scheduler. A thread can only stay active on a scheduler for its quantum, which is 4 ms at most, and the `LIKE` makes the filter so expensive that the evaluation can't finish within that time. So the thread yields, goes back to the runnable queue with an `SOS_SCHEDULER_YIELD` wait, and when it comes back it has to evaluate the event again. Since the filter is still expensive, it yields again, and it can stay in that loop for a long time.

Even though the article only mentions `wait_info`, `wait_completed` is affected too. I have already had the problems the article describes in production with an XE using `wait_completed`, and in my tests it made the `ALTER` more than twice as slow. When I asked whether it could be fixed, the answer from support was that it would need a big change in the XEvents module, so the behavior was considered "by design".

## Conclusion

On SQL Server 2025 I was able to reproduce the behavior. A simple `ALTER PROCEDURE` that takes 200 ms ran for more than 7 minutes, using CPU the whole time, only because of an XE with a `LIKE` on `sql_text` that looks harmless to anyone who doesn't know about this problem. When the filter finds the value early in the text, the impact is smaller. When it doesn't match, which is what happens for every other session on the instance, the cost explodes. With 154 sessions running, the long quick queries practically stopped, and even the short ones ran a lot less.

What I couldn't reproduce in the lab were the dumps. In my tests the instance always kept answering, and `KILL` worked. But that doesn't mean they can't happen. I have already seen dumps in production caused by this exact scenario, and Microsoft's article still lists access violations, non-yielding scheduler dumps and queries that can't be killed as possible symptoms of this configuration. A lab on my own machine is far from every production scenario.

XE is lighter than Profiler, but lighter doesn't mean free. Every event and every filter has a cost, and as these tests show, a filter like this can still have a big impact on a busy instance.

So the advice still stands. Avoid filtering `wait_info` (or `wait_completed`) with a `LIKE` on `sql_text`. If you need to track a specific query, prefer a filter that doesn't need to read the whole query text, like `session_id` or `query_hash_signed`, use `equal` when you know the exact text, or combine filters to narrow it down. And whatever the filter, always add a `duration` filter to reduce the impact of the collection.

## References

- [Extended Events overview](https://learn.microsoft.com/en-us/sql/relational-databases/extended-events/extended-events)
- [SQL Server Profiler](https://learn.microsoft.com/en-us/sql/tools/sql-server-profiler/sql-server-profiler)
- [Access violations and memory dump files](https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/backup-restore/access-violations-memory-dump-files)
- [Thread and task architecture guide](https://learn.microsoft.com/en-us/sql/relational-databases/thread-and-task-architecture-guide)
- [sys.dm_os_wait_stats (Transact-SQL)](https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-os-wait-stats-transact-sql)
