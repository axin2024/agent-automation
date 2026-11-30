CREATE TABLE IF NOT EXISTS case_evaluation_sets (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    dataset CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant, environment, dataset),
    FOREIGN KEY (tenant) REFERENCES tenants(tenant)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_evaluation_runs (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    evaluation CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    dataset CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    state ENUM('ready','paused','budget-exhausted','complete') NOT NULL DEFAULT 'ready',
    units INT UNSIGNED NOT NULL DEFAULT 0,
    payload JSON NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant, environment, evaluation),
    FOREIGN KEY (tenant,environment,dataset) REFERENCES case_evaluation_sets(tenant,environment,dataset)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_evaluation_attempts (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    evaluation CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    sample_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    attempt SMALLINT UNSIGNED NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant,environment,evaluation,sample_id,attempt),
    FOREIGN KEY (tenant,environment,evaluation) REFERENCES case_evaluation_runs(tenant,environment,evaluation)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_template_active (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    case_type VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    template_revision INT UNSIGNED NOT NULL,
    generation INT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant,environment,case_type),
    FOREIGN KEY (tenant,environment,case_type,template_revision) REFERENCES case_type_versions(tenant,environment,case_type,revision)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_template_releases (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    case_type VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    generation INT UNSIGNED NOT NULL,
    evaluation CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    state ENUM('published','rolled-back') NOT NULL,
    template_revision INT UNSIGNED NOT NULL,
    prior_revision INT UNSIGNED NOT NULL,
    actor VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (tenant,environment,case_type,generation),
    FOREIGN KEY (tenant,environment,evaluation) REFERENCES case_evaluation_runs(tenant,environment,evaluation),
    FOREIGN KEY (tenant,environment,case_type,template_revision) REFERENCES case_type_versions(tenant,environment,case_type,revision)
) ENGINE=InnoDB;
