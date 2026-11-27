---
title: "Your Trigger Failed. Your Transaction Rolled Back."
description: "An error inside a trigger can roll back the statement that fired it. A SQL Server test shows how it happens, a workaround with TRY CATCH and sp_executesql, and where that workaround stops working."
pubDatetime: 2026-11-27T12:00:00Z
---

The first of the four ACID properties of relational databases is Atomicity. It guarantees that all operations inside a transaction are treated as a single unit. So either all of them are applied, or none of them is. In other words, if a transaction has 5 commands and one of them fails, the idea is that all 5 are rolled back, even though only one of them had a problem.

In SQL Server, though, that depends on the SET XACT_ABORT setting. With the default (OFF), many errors roll back only the statement that failed, and the transaction keeps going.

Triggers are an example of where this shows up. The trigger and the statement that fires it are treated as a single transaction, so every operation the trigger performs belongs to the same logical unit of work. And inside a trigger, XACT_ABORT is ON by default. So if the trigger raises an error, SQL Server treats it as a failure of the transaction as a whole, and rolls back the statement that fired the trigger too.

## Table of contents

## The test scenario

To see this behavior in practice, I set up the following scenario.

- An employee table, `TB_EMPLOYEE`, with the employee's name and salary.
- An audit table, `TB_EMPLOYEE_AUDIT`, that logs every change to the salary column.
- An audit trigger, `TRG_TB_EMPLOYEE`, that fires on every update to the employee table.

If you want to follow along, this script creates everything:

```sql
CREATE TABLE [dbo].[TB_EMPLOYEE] (
    [ID]     INT           NOT NULL PRIMARY KEY,
    [NAME]   VARCHAR(100)  NOT NULL,
    [SALARY] DECIMAL(10,2) NOT NULL
);

CREATE TABLE [dbo].[TB_EMPLOYEE_AUDIT] (
    [ID_AUDIT]       TINYINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    [SPID]           SMALLINT,
    [ID_TB_EMPLOYEE] INT,
    [EventDate]      DATETIME,
    [SALARY_BEFORE]  DECIMAL(10,2),
    [SALARY_AFTER]   DECIMAL(10,2),
    [LOGIN_NAME]     SYSNAME
);
GO

INSERT INTO [dbo].[TB_EMPLOYEE] VALUES (1, 'Gabriel da Silva', 1000.00);
GO

CREATE OR ALTER TRIGGER [dbo].[TRG_TB_EMPLOYEE] ON [dbo].[TB_EMPLOYEE]
AFTER UPDATE
AS
BEGIN
    INSERT INTO [dbo].[TB_EMPLOYEE_AUDIT]
    SELECT @@SPID,
           D.[ID],
           GETDATE(),
           D.[SALARY],
           I.[SALARY],
           ORIGINAL_LOGIN()
    FROM INSERTED I
    INNER JOIN DELETED D ON I.[ID] = D.[ID];
END
GO
```

The employee table has a single row:

```sql
SELECT * FROM [TB_EMPLOYEE];
```

| ID  | NAME             | SALARY  |
| --- | ---------------- | ------- |
| 1   | Gabriel da Silva | 1000.00 |

With the audit trigger in place, I'll update the salary from $1,000 to $2,000. Notice that two rows were affected, the one in the employee table and the one the trigger inserted in the audit table:

```sql
UPDATE [TB_EMPLOYEE] SET SALARY = 2000 WHERE ID = 1;
```

```text
(1 row affected)

(1 row affected)
```

Checking the audit table, we can see the change was logged:

```sql
SELECT * FROM [TB_EMPLOYEE_AUDIT];
```

| ID_AUDIT | SPID | ID_TB_EMPLOYEE | EventDate               | SALARY_BEFORE | SALARY_AFTER |
| -------- | ---- | -------------- | ----------------------- | ------------- | ------------ |
| 1        | 71   | 1              | 2026-11-27 13:30:37.180 | 1000.00       | 2000.00      |

## First error, a lost connection

To show an error in practice, I simulated an unlikely scenario where the audit log is stored on another instance through a linked server:

```sql
CREATE OR ALTER TRIGGER [dbo].[TRG_TB_EMPLOYEE] ON [dbo].[TB_EMPLOYEE]
AFTER UPDATE
AS
BEGIN
    INSERT INTO [INSTANCE2].[DB_TRIGGER].[dbo].[TB_EMPLOYEE_AUDIT]
    SELECT @@SPID,
           D.[ID],
           GETDATE(),
           D.[SALARY],
           I.[SALARY],
           ORIGINAL_LOGIN()
    FROM INSERTED I
    INNER JOIN DELETED D ON I.[ID] = D.[ID];
END
```

What happens if, for example, the connection between the two instances is lost?

Going back to the first update, let's give the employee another raise, this time from $2,000 to $3,000:

```sql
UPDATE [TB_EMPLOYEE] SET SALARY = 3000 WHERE ID = 1;
```

```text
OLE DB provider "MSOLEDBSQL" for linked server "INSTANCE2" returned message "Login timeout expired".
OLE DB provider "MSOLEDBSQL" for linked server "INSTANCE2" returned message "A network-related or instance-specific error has occurred while establishing a connection to SQL Server. Server is not found or not accessible. Check if instance name is correct and if SQL Server is configured to allow remote connections. For more information see SQL Server Books Online.".
Msg -1, Level 16, State 1, Line 0
SQL Server Network Interfaces: Error Locating Server/Instance Specified [xFFFFFFFF].
```

Since the instances can no longer talk to each other, the trigger can't insert into the audit table, and the whole transaction fails. The way this trigger was written, nobody can update the employee table until the connection is back.

## Second error, an overflow

Another possible error in the trigger is a column overflow. Back on the local audit table, I tried to raise the salary to $4,500:

```sql
UPDATE [TB_EMPLOYEE] SET SALARY = 4500 WHERE ID = 1;
```

```text
Msg 8115, Level 16, State 1, Procedure TRG_TB_EMPLOYEE, Line 5
Arithmetic overflow error converting IDENTITY to data type tinyint.
Arithmetic overflow occurred.
```

If we check the employee table, the salary wasn't updated. It's still at the last value that worked:

| ID  | NAME             | SALARY  |
| --- | ---------------- | ------- |
| 1   | Gabriel da Silva | 4000.00 |

In this case, I created the `ID_AUDIT` column of the audit table as `TINYINT`, which only goes up to 255. Looking at the audit table, the column was already at its limit:

| ID_AUDIT | SPID | ID_TB_EMPLOYEE | EventDate               | SALARY_BEFORE | SALARY_AFTER |
| -------- | ---- | -------------- | ----------------------- | ------------- | ------------ |
| 254      | 71   | 1              | 2026-11-27 13:32:19.880 | 3000.00       | 3500.00      |
| 255      | 71   | 1              | 2026-11-27 13:32:25.887 | 3500.00       | 4000.00      |

The column is an identity, so the next value would be 256. The data type doesn't allow anything above 255, and the insert fails.

A few other scenarios where the trigger could fail and take the main transaction down with it:

- The trigger references an object that doesn't exist.
- A permission error.
- The trigger's statements get blocked.
- Invalid conversions.

## How to keep a trigger error from rolling back everything

OK, we've seen the problem. But how do we stop an error in the trigger from rolling back the whole transaction?

There's no 100% safe solution. Depending on the error the trigger raises, there's no way to stop SQL Server from rolling back the entire transaction, including the statement that fired the trigger.

For some errors, like trying to insert the log into a table that doesn't exist, we can run the command through `sp_executesql` inside a `TRY CATCH` block and use `SET XACT_ABORT OFF`. Each piece has a job. Since XACT_ABORT is ON by default inside triggers, turning it OFF keeps SQL Server from rolling back the whole transaction as soon as an error happens. And `TRY CATCH` doesn't catch object name resolution errors that happen at the same level, so running the `INSERT` through `sp_executesql` moves it one level down, where the `CATCH` block can handle it. Again, this doesn't work for every error.

Let me be clear that this isn't a real solution. It's a huge workaround, and I'd only use it when there's no better option. In the example I'm using, the code looks like this:

```sql
CREATE OR ALTER TRIGGER [dbo].[TRG_TB_EMPLOYEE] ON [dbo].[TB_EMPLOYEE]
AFTER UPDATE
AS BEGIN
    SET XACT_ABORT OFF

    DECLARE @EMPLOYEE_ID INT, @SALARY_BEFORE DECIMAL(10,2), @SALARY_AFTER DECIMAL(10,2)

    BEGIN TRY
        SELECT @EMPLOYEE_ID = D.[ID], @SALARY_BEFORE = D.[SALARY], @SALARY_AFTER = I.[SALARY]
            FROM INSERTED I
            INNER JOIN DELETED D ON I.[ID] = D.[ID]

        EXECUTE sp_executesql N'
            INSERT INTO [TB_EMPLOYEE_AUDIT] VALUES(@@SPID, @EMPLOYEE_ID, GETDATE(), @SALARY_BEFORE, @SALARY_AFTER, ORIGINAL_LOGIN())',
            N'@EMPLOYEE_ID INT, @SALARY_BEFORE DECIMAL(10,2), @SALARY_AFTER DECIMAL(10,2)', @EMPLOYEE_ID, @SALARY_BEFORE, @SALARY_AFTER
    END TRY

    BEGIN CATCH
        PRINT ERROR_MESSAGE()
    END CATCH
END
```

Now, even if the trigger tries to insert the log into a table that doesn't exist (I changed the table name inside `sp_executesql` to `TB_EMPLOYEE_OLD`), the update still goes through:

```sql
UPDATE [TB_EMPLOYEE] SET SALARY = 5500 WHERE ID = 1;
```

```text
Invalid object name 'TB_EMPLOYEE_OLD'.

(1 row affected)
```

And the row was updated:

| ID  | NAME             | SALARY  |
| --- | ---------------- | ------- |
| 1   | Gabriel da Silva | 5500.00 |

Since the trigger's insert failed, no audit row was written. The error message above only shows up because of the `PRINT` I added in the `CATCH` block. If you leave that block without a message, the statement runs like a regular update, even with the error in the trigger:

```text
(1 row affected)
```

## Where the workaround fails

If the error inside the trigger is an invalid conversion, like trying to insert a letter into a `datetime` column, the whole transaction is still rolled back, even with the changes we made to the trigger, and the update doesn't happen:

```sql
UPDATE [TB_EMPLOYEE] SET SALARY = 6000 WHERE ID = 1;
```

```text
(0 rows affected)
Conversion failed when converting date and/or time from character string.
Msg 3616, Level 16, State 1, Line 1
An error was raised during trigger execution. The batch has been aborted and the user transaction, if any, has been rolled back.
```

The `SALARY` column still holds the value from the last update that worked:

| ID  | NAME             | SALARY  |
| --- | ---------------- | ------- |
| 1   | Gabriel da Silva | 5500.00 |

The SET XACT_ABORT documentation warns about this. Depending on the error, the entire transaction may be rolled back even when XACT_ABORT is OFF.

## Conclusion

There's no reliable solution that covers every scenario and keeps the whole transaction from rolling back when an error happens inside a trigger. We could add a lot of validation to the trigger to reduce the number of possible errors, but keep in mind that **the more commands we add to a trigger, the more resources it needs to run, which can cause other problems, like slower queries.**

That's because the trigger runs inside the same transaction as the statement that fired it. The statement only finishes when the trigger finishes, so every second the trigger takes is added to the total execution time of the main query. In the linked server test, for example, the update had to wait for the remote login timeout before it failed.

**What matters here is knowing how rollback behaves with triggers, and always being careful when you create them, so that an error in a trigger doesn't directly hurt the execution of other queries.**

## References

- [SET XACT_ABORT (Transact-SQL)](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-xact-abort-transact-sql)
- [BEGIN TRANSACTION (Transact-SQL)](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/begin-transaction-transact-sql)
- [TRY...CATCH (Transact-SQL)](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/try-catch-transact-sql)
- [DML triggers](https://learn.microsoft.com/en-us/sql/relational-databases/triggers/dml-triggers)
- [How to ignore errors in a trigger and perform the respective operation in MS SQL Server (Stack Overflow)](https://stackoverflow.com/questions/17722967/how-to-ignoring-errors-in-trigger-and-perform-respective-operation-in-ms-sql-ser)
