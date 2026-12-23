---
title: "Hypothetical Indexes, Real Dumps"
description: "Asking Copilot in SSMS to test an index on a slow view was enough for it to trigger a stack dump in SQL Server, and Copilot never noticed."
pubDatetime: 2026-12-23T05:15:00Z
---

Picture a slow report. It reads a view that sums orders per customer, and the table behind it has grown. Before building a real index on the view, which would take minutes and a few GB, I did the sensible thing and asked Copilot in SSMS 22 whether the index was even worth it first.

That's about as routine as tuning gets. A tuning question about a view, handed to a tool built for exactly this. And yet, under the right shape, a request like that is enough for Copilot to trigger a stack dump in SQL Server.

I was reading [a LinkedIn post by Mark Varnas](https://www.linkedin.com/posts/markvarnas_microsoft-has-added-query-tuning-to-github-activity-7541065221520519168-Ksko) about the new query tuning feature in GitHub Copilot's Agent mode in SSMS. One of the points in the post is that Copilot can test a hypothetical index to see how the optimizer would use it. That caught my attention because I've had my own experience with hypothetical indexes and stack dumps (I even left [a comment about it](https://eitanblumin.com/2021/12/27/performance-tuning-like-a-pro-with-hypothetical-indexes/#comment-762) on Eitan Blumin's blog back in 2024).

## When Copilot tests the index

This is the report query I had open in the editor, in a lab database. Its plan scanned Orders, a table with 40 million rows. The view behind it was schema-bound and had no index yet, so it was a candidate for an indexed view.

```sql
SELECT CustomerId, SUM(Total) AS Total
FROM dbo.vw_SalesByCustomer
WHERE CustomerId = 42
GROUP BY CustomerId;
```

I asked Copilot to test a hypothetical index on the view, to make sure the query actually used that index, and to show me the plan.

![The prompt asking Copilot to test a hypothetical index on the view, and Copilot planning a hypothetical clustered index inside a transaction](./images/01-copilot-prompt-hypothetical-index.png)

Copilot read the view definition and, inside a transaction, created a hypothetical clustered index on the view, with statistics but no data. It checked that is_hypothetical was 1 and asked for the estimated plan with an explicit index hint. SQL Server rejected the hint, saying the index didn't exist. Next it tried NOEXPAND, which is the way to force a query through a view's index, and got an internal query processor error. It also compiled the report without any hint, and that plan ignored the index. Then it rolled back, confirmed the test index was gone, and reported that it couldn't prove the benefit.

![Copilot reporting that the NOEXPAND compile returned an internal query processor error and that it rolled the transaction back](./images/02-copilot-noexpand-error.png)

On the server, that NOEXPAND compile had produced a stack dump. The errorlog shows it being written to SQLDump0243.txt. The session survived with error 8624, and sys.dm_server_memory_dumps stayed empty, because no .mdmp file was written. Anyone watching only that DMV wouldn't see it.

![The SQL Server errorlog showing the stack dump being written to SQLDump0243.txt](./images/03-errorlog-stack-dump.png)

What triggered the dump was NOEXPAND on a view whose clustered index was hypothetical. The hypothetical index came from my request, and NOEXPAND was Copilot's choice. Copilot only saw error 8624, which doesn't mention a dump, so its answer says nothing about one.

## Reproducing it by hand

If you want to see the bug directly, it takes a schema-bound view with no index, a hypothetical clustered index, and a read with NOEXPAND. The view here is a reduced version of the one from the Copilot test, which also joined Customers and Products. Run it in a session with the SET options that indexed views require.

```sql
CREATE TABLE dbo.Orders (
    OrderId    int IDENTITY PRIMARY KEY,
    CustomerId int NOT NULL,
    Amount     decimal(12,2) NOT NULL
);

INSERT dbo.Orders (CustomerId, Amount)
SELECT TOP (100000)
    n % 5000,
    (n % 1000) / 10.0
FROM (
    SELECT ROW_NUMBER() OVER (ORDER BY (SELECT 1)) AS n
    FROM sys.all_columns AS a
    CROSS JOIN sys.all_columns AS b
) AS q;
GO
CREATE VIEW dbo.vw_SalesByCustomer
WITH SCHEMABINDING
AS
SELECT
    CustomerId,
    COUNT_BIG(*) AS Orders,
    SUM(Amount) AS Total
FROM dbo.Orders
GROUP BY
    CustomerId;
GO
CREATE UNIQUE CLUSTERED INDEX ix_vw_SalesByCustomer
ON dbo.vw_SalesByCustomer (CustomerId)
WITH (STATISTICS_ONLY = -1);
GO
SELECT *
FROM dbo.vw_SalesByCustomer WITH (NOEXPAND)
WHERE CustomerId = 42;
```

The CREATE is quiet. The SELECT with NOEXPAND is what triggers it.

To check whether it left a dump:

```sql
EXEC sp_readerrorlog 0, 1, N'Stack Dump';
```

## What happens on the server

When the SELECT with NOEXPAND is compiled, SQL Server hits an access violation. The errorlog shows EXCEPTION_ACCESS_VIOLATION, a stack dump being written to a SQLDump file, and error 17310, and SQL Server ends that session. In my tests the instance stayed up and never restarted. The query doesn't even need to run. Asking only for the estimated plan was enough to get the same result. My focus here was SQL Server 2025, but I also reproduced the basic case on SQL Server 2016 SP3 and 2022 CU28.

My reading of the tests is that the view ends up with no real index to read. The hypothetical clustered index is stored with index_id 2, not 1, and NOEXPAND tells the optimizer to treat the view like a table with a clustered index. With no index at all, the same query gets a clean error. And if I create the real clustered index after the hypothetical one, the error goes away, even with the hypothetical index still there. So the hypothetical index alone isn't the problem. The problem is having it without a real one behind it.

That's still an interpretation of the symptoms, not something I can prove, and I couldn't find this case documented anywhere. I reported it to Microsoft, and you can follow or upvote it [here](https://feedback.azure.com/d365community/idea/08747006-8ffe-f111-bcef-6045bdb6277d).

## What this really says

To be fair, Copilot wasn't the root problem. It ran the same commands a DBA or a tuning script would run to test an index cheaply, and the bug is in how SQL Server handles a hypothetical index on a view. Anyone who runs those commands can hit the same bug, with or without AI.

The difference is in what happens around those commands. A DBA usually knows the environment and would probably stop to investigate an internal query processor error. Copilot treated it as a test that didn't work and went on with its answer.

In this case the instance stayed up. But that's not something to count on. Depending on what is executed and which bug it hits, an access violation can also take the whole instance down.

That's why it's worth validating what AI is about to execute, even when the command looks harmless. It also raises a question we'll have to answer more and more often. How far should we let AI run commands on production databases?

It's also worth remembering that STATISTICS_ONLY, the option that creates a hypothetical index, isn't documented in [CREATE INDEX](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-index-transact-sql). So I'd avoid running it in production, especially on views. If you want to evaluate an indexed view, a test environment is a safer place to do it.

I also found other scenarios where a hypothetical index ends in a dump, and I'll cover those in a separate post.

## References

- [Query performance tuning with GitHub Copilot in SSMS (preview)](https://learn.microsoft.com/en-us/ssms/github-copilot/query-performance-tuning-ssms-github-copilot)
- [Table hints (Transact-SQL)](https://learn.microsoft.com/en-us/sql/t-sql/queries/hints-transact-sql-table)
- [Create indexed views](https://learn.microsoft.com/en-us/sql/relational-databases/views/create-indexed-views)
- [sys.indexes (Transact-SQL)](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-indexes-transact-sql)
- [sys.dm_server_memory_dumps (Transact-SQL)](https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-server-memory-dumps-transact-sql)
- [Database Engine events and errors (8000 to 8999)](https://learn.microsoft.com/en-us/sql/relational-databases/errors-events/database-engine-events-and-errors-8000-to-8999)
- [Eitan Blumin, Performance tuning like a pro with hypothetical indexes](https://eitanblumin.com/2021/12/27/performance-tuning-like-a-pro-with-hypothetical-indexes/)
- [Exception when selecting from sysindexes in SQL Server 2005](https://learn.microsoft.com/en-us/archive/blogs/sqlserverfaq/exception-when-selecting-from-sysindexes-in-sql-server-2005)
