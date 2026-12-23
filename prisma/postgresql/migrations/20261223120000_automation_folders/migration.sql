CREATE TABLE "AutomationFolderState" (
    "shop" TEXT NOT NULL PRIMARY KEY,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "folders" TEXT NOT NULL DEFAULT '[]'
);
