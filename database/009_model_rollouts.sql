CREATE TABLE IF NOT EXISTS case_model_rollouts (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    rollout CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    case_type VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    evaluation CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    stage ENUM('shadow','canary','stopped') NOT NULL DEFAULT 'shadow',
    authorized BOOLEAN NOT NULL DEFAULT TRUE,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    config JSON NOT NULL,
    cohort JSON NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY(tenant,environment,rollout),
    KEY case_routing(tenant,environment,case_type,stage),
    FOREIGN KEY(tenant,environment,evaluation) REFERENCES case_evaluation_runs(tenant,environment,evaluation)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_model_requests (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    rollout CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    kind ENUM('probe','shadow','canary') NOT NULL,
    item VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    state ENUM('queued','sending','ready','manual') NOT NULL DEFAULT 'queued',
    input_data JSON NOT NULL,
    baseline JSON,
    expected_label VARCHAR(12),
    risk VARCHAR(12) NOT NULL,
    result JSON,
    meter JSON,
    cost_milli BIGINT UNSIGNED,
    reserve_milli BIGINT UNSIGNED NOT NULL DEFAULT 0,
    started_at DATETIME(6),
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY(tenant,environment,rollout,request_id),
    UNIQUE KEY request_item(tenant,environment,rollout,kind,item),
    FOREIGN KEY(tenant,environment,rollout) REFERENCES case_model_rollouts(tenant,environment,rollout)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_model_reviews (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    rollout CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    revision INT UNSIGNED NOT NULL,
    label VARCHAR(12) NOT NULL,
    judgment VARCHAR(32) NOT NULL,
    evidence VARCHAR(400) NOT NULL,
    risk VARCHAR(12) NOT NULL,
    actor VARCHAR(64) NOT NULL,
    PRIMARY KEY(tenant,environment,rollout,request_id,revision),
    FOREIGN KEY(tenant,environment,rollout,request_id) REFERENCES case_model_requests(tenant,environment,rollout,request_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_model_handoffs (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    rollout CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    reason VARCHAR(64) NOT NULL,
    transferred_by VARCHAR(64) NOT NULL,
    accepted_by VARCHAR(64),
    accepted_at DATETIME(6),
    PRIMARY KEY(tenant,environment,rollout,request_id),
    FOREIGN KEY(tenant,environment,rollout,request_id) REFERENCES case_model_requests(tenant,environment,rollout,request_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS case_model_routes (
    tenant VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    environment ENUM('test','production') NOT NULL,
    rollout CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    case_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    branch ENUM('baseline','candidate') NOT NULL,
    template_revision INT UNSIGNED NOT NULL,
    PRIMARY KEY(tenant,environment,case_id),
    FOREIGN KEY(tenant,environment,rollout) REFERENCES case_model_rollouts(tenant,environment,rollout),
    FOREIGN KEY(tenant,environment,case_id) REFERENCES service_cases(tenant,environment,case_id)
) ENGINE=InnoDB;
