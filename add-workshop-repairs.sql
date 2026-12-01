-- ============================================================
-- Workshop repairs (2026-12-01)
--
-- Workshop items sent outside for repair, driven by the system:
--   Workshop raises a repair job  -> Workshop HOD approves sending it out
--   -> Workshop sends it out       -> the repairer confirms receipt and
--      sends a quotation (public link, or staff record it for them)
--   -> Director approves the quote -> Procurement raises the LPO in Busy
--      ("Repair and Maintenance", qty 1 at the quote, store chosen per job)
--   -> Workshop confirms the item came back (repaired / not repaired).
--
--   RepairJobs       one row per item sent out (Busy item or typed name)
--   RepairJobEvents  every step, who did it (or "Repairer via link") and when
--
-- Safe to re-run.
-- ============================================================
SET NOCOUNT ON;

IF OBJECT_ID('dbo.RepairJobs', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.RepairJobs (
    RepairJobId        INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_RepairJobs PRIMARY KEY,
    JobNo              VARCHAR(20)    NOT NULL CONSTRAINT UQ_RepairJobs_JobNo UNIQUE,   -- REP-yyyymmdd-nnnn
    ItemName           NVARCHAR(200)  NOT NULL,
    IsBusyItem         BIT            NOT NULL CONSTRAINT DF_RepairJobs_IsBusyItem DEFAULT 0,
    Qty                DECIMAL(12,2)  NOT NULL CONSTRAINT DF_RepairJobs_Qty DEFAULT 1,
    Unit               NVARCHAR(30)   NULL,
    SerialNo           NVARCHAR(100)  NULL,        -- serial / asset tag / machine it came off
    Fault              NVARCHAR(1000) NOT NULL,
    BusyStore          NVARCHAR(60)   NOT NULL,    -- Busy Material Centre the LPO is raised against
    RepairerSupplierId INT            NULL CONSTRAINT FK_RepairJobs_Supplier REFERENCES dbo.Suppliers(SupplierId),
    RepairerName       NVARCHAR(200)  NOT NULL,
    RepairerPhone      NVARCHAR(40)   NULL,
    RepairerEmail      NVARCHAR(200)  NULL,
    Status             VARCHAR(30)    NOT NULL,
    Token              UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_RepairJobs_Token DEFAULT NEWID(),  -- the repairer's link
    CreatedBy          INT            NOT NULL,
    CreatedAt          DATETIME2      NOT NULL CONSTRAINT DF_RepairJobs_CreatedAt DEFAULT SYSUTCDATETIME(),
    HodBy              INT            NULL,
    HodAt              DATETIME2      NULL,
    HodRemarks         NVARCHAR(500)  NULL,
    SentBy             INT            NULL,
    SentAt             DATETIME2      NULL,
    SentNotes          NVARCHAR(500)  NULL,
    ReceivedAt         DATETIME2      NULL,        -- repairer confirmed receipt
    ReceivedVia        VARCHAR(10)    NULL,        -- Link | Staff
    QuoteAmount        DECIMAL(14,2)  NULL,
    QuoteVat           VARCHAR(10)    NULL,        -- Inclusive | Exclusive | Exempt
    QuoteDays          INT            NULL,        -- days to repair once the LPO is out
    QuoteNotes         NVARCHAR(1000) NULL,
    QuoteFileUrl       NVARCHAR(300)  NULL,
    QuotedAt           DATETIME2      NULL,
    QuotedVia          VARCHAR(10)    NULL,        -- Link | Staff
    DirectorBy         INT            NULL,
    DirectorAt         DATETIME2      NULL,
    DirectorRemarks    NVARCHAR(500)  NULL,
    LpoSupplierId      INT            NULL,        -- the Busy party the LPO went to
    BusyPurOrdNo       VARCHAR(50)    NULL,
    BusyVchCode        INT            NULL,
    LpoTotal           DECIMAL(14,2)  NULL,
    LpoBy              INT            NULL,
    LpoAt              DATETIME2      NULL,
    ReturnOutcome      VARCHAR(15)    NULL,        -- Repaired | NotRepaired
    ReturnedAt         DATETIME2      NULL,
    ReturnedBy         INT            NULL,
    ReturnRemarks      NVARCHAR(500)  NULL,
    UpdatedAt          DATETIME2      NULL
  );
  CREATE INDEX IX_RepairJobs_Status ON dbo.RepairJobs (Status, CreatedAt);
  CREATE UNIQUE INDEX UX_RepairJobs_Token ON dbo.RepairJobs (Token);
  PRINT 'Created dbo.RepairJobs';
END
GO

IF OBJECT_ID('dbo.RepairJobEvents', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.RepairJobEvents (
    EventId     INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_RepairJobEvents PRIMARY KEY,
    RepairJobId INT            NOT NULL CONSTRAINT FK_RepairJobEvents_Job REFERENCES dbo.RepairJobs(RepairJobId),
    Action      VARCHAR(40)    NOT NULL,
    FromStatus  VARCHAR(30)    NULL,
    ToStatus    VARCHAR(30)    NULL,
    UserId      INT            NULL,           -- NULL when the repairer acted through the link
    Actor       NVARCHAR(200)  NULL,
    Remarks     NVARCHAR(1000) NULL,
    At          DATETIME2      NOT NULL CONSTRAINT DF_RepairJobEvents_At DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX IX_RepairJobEvents_Job ON dbo.RepairJobEvents (RepairJobId, At);
  PRINT 'Created dbo.RepairJobEvents';
END
GO
