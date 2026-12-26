CREATE TABLE "app_rating_events" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"module" text NOT NULL,
	"dedupe_key" text,
	"skill_type" text DEFAULT 'unclassified' NOT NULL,
	"puzzle_rating" integer NOT NULL,
	"puzzle_deviation" real DEFAULT 0 NOT NULL,
	"score" integer NOT NULL,
	"played_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_rating_overview_rate_limits" (
	"user_id" text PRIMARY KEY NOT NULL,
	"window_started_at" bigint NOT NULL,
	"request_count" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_rating_performance_cache" (
	"user_id" text PRIMARY KEY NOT NULL,
	"games" integer NOT NULL,
	"last_event_id" text,
	"computed_at" bigint NOT NULL,
	"summary_json" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_rating_performance_locks" (
	"user_id" text PRIMARY KEY NOT NULL,
	"lock_token" text NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_rating_skill_state" (
	"user_id" text NOT NULL,
	"skill_type" text NOT NULL,
	"rating" double precision NOT NULL,
	"deviation" double precision NOT NULL,
	"volatility" double precision NOT NULL,
	"games" integer DEFAULT 0 NOT NULL,
	"wins" integer DEFAULT 0 NOT NULL,
	"last_event_id" text,
	"updated_at" bigint,
	CONSTRAINT "app_rating_skill_state_user_id_skill_type_pk" PRIMARY KEY("user_id","skill_type")
);
--> statement-breakpoint
CREATE TABLE "app_rating_state" (
	"user_id" text PRIMARY KEY NOT NULL,
	"rating" double precision NOT NULL,
	"deviation" double precision NOT NULL,
	"volatility" double precision NOT NULL,
	"games" integer DEFAULT 0 NOT NULL,
	"wins" integer DEFAULT 0 NOT NULL,
	"modules" text DEFAULT '{}' NOT NULL,
	"last_event_id" text,
	"updated_at" bigint
);
--> statement-breakpoint
CREATE TABLE "attacked_exercises" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"position" integer NOT NULL,
	"fen" text NOT NULL,
	"orientation" text NOT NULL,
	"answer" text NOT NULL,
	"puzzle_rating" integer DEFAULT 1500 NOT NULL,
	"puzzle_deviation" real DEFAULT 0 NOT NULL,
	"served_at" bigint NOT NULL,
	"solved_at" bigint,
	"gave_up_at" bigint,
	"wrong_clicks" integer DEFAULT 0 NOT NULL,
	"level_index" integer DEFAULT 0 NOT NULL,
	"found" text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attacked_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"started_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
CREATE TABLE "attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"round" integer NOT NULL,
	"started_at" bigint NOT NULL,
	"duration_ms" integer NOT NULL,
	"result" text NOT NULL,
	"moves_played" integer DEFAULT 0 NOT NULL,
	"failed_at_move" integer,
	"first_move_ms" integer,
	"first_move_time_ms" integer,
	"time_to_first_move_ms" integer,
	"pre_first_move_ms" integer,
	"pre_first_move_time_ms" integer,
	"calculation_ms" integer,
	"calculation_time_ms" integer,
	"hidden_ply" integer,
	"hidden_ply_count" integer,
	"hidden_plies" integer,
	"time_limit_violated" integer,
	"timed_out" integer,
	"solution_length" integer
);
--> statement-breakpoint
CREATE TABLE "daily_plan_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"plan_date" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"kind" text NOT NULL,
	"started_at" bigint NOT NULL,
	"duration_ms" integer NOT NULL,
	"result" text NOT NULL,
	"moves_played" integer DEFAULT 0 NOT NULL,
	"failed_at_move" integer,
	"first_move_ms" integer,
	"first_move_time_ms" integer,
	"time_to_first_move_ms" integer,
	"pre_first_move_ms" integer,
	"pre_first_move_time_ms" integer,
	"calculation_ms" integer,
	"calculation_time_ms" integer,
	"hidden_ply" integer,
	"hidden_ply_count" integer,
	"hidden_plies" integer,
	"time_limit_violated" integer,
	"timed_out" integer,
	"solution_length" integer
);
--> statement-breakpoint
CREATE TABLE "daily_plan_hanging_exercises" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"plan_date" text NOT NULL,
	"type" text NOT NULL,
	"fen" text NOT NULL,
	"payload" text NOT NULL,
	"answer" text NOT NULL,
	"puzzle_rating" integer DEFAULT 1500 NOT NULL,
	"puzzle_deviation" real DEFAULT 0 NOT NULL,
	"completed_at" bigint,
	"gave_up_at" bigint
);
--> statement-breakpoint
CREATE TABLE "daily_plan_items" (
	"user_id" text NOT NULL,
	"plan_date" text NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"completed_at" bigint,
	"result" text,
	CONSTRAINT "daily_plan_items_user_id_plan_date_position_pk" PRIMARY KEY("user_id","plan_date","position")
);
--> statement-breakpoint
CREATE TABLE "daily_plan_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"review_count" integer DEFAULT 50 NOT NULL,
	"rating_count" integer DEFAULT 5 NOT NULL,
	"calculation_count" integer DEFAULT 5 NOT NULL,
	"blind_count" integer DEFAULT 5 NOT NULL,
	"hanging_count" integer DEFAULT 5 NOT NULL,
	"endgame_enabled" integer DEFAULT 1 NOT NULL,
	"endgame_material_family" text DEFAULT 'KPvK' NOT NULL,
	"endgame_side" text DEFAULT 'white' NOT NULL,
	"endgame_objective" text DEFAULT 'win' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "daily_plan_weekly_endgame" (
	"user_id" text PRIMARY KEY NOT NULL,
	"challenge_id" text NOT NULL,
	"week_key" text NOT NULL,
	"completed_at" bigint
);
--> statement-breakpoint
CREATE TABLE "daily_plans" (
	"user_id" text NOT NULL,
	"plan_date" text NOT NULL,
	"puzzle_rating" integer,
	"rating_min" integer,
	"rating_max" integer,
	"hanging_ready" integer DEFAULT 0 NOT NULL,
	"blind_ready" integer DEFAULT 0 NOT NULL,
	"settings_applied" integer DEFAULT 1 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "daily_plans_user_id_plan_date_pk" PRIMARY KEY("user_id","plan_date")
);
--> statement-breakpoint
CREATE TABLE "endgame_attempt_receipts" (
	"user_id" text NOT NULL,
	"id" text NOT NULL,
	"challenge_id" text NOT NULL,
	"result" text NOT NULL,
	"request_hash" text NOT NULL,
	"started_at" bigint NOT NULL,
	"training_move_count" integer DEFAULT 0 NOT NULL,
	"optimal" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "endgame_attempt_receipts_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "endgame_attempts" (
	"id" text NOT NULL,
	"user_id" text NOT NULL,
	"challenge_id" text NOT NULL,
	"result" text NOT NULL,
	"started_at" bigint NOT NULL,
	"duration_ms" integer NOT NULL,
	"moves_json" text DEFAULT '[]' NOT NULL,
	CONSTRAINT "endgame_attempts_user_id_id_pk" PRIMARY KEY("user_id","id")
);
--> statement-breakpoint
CREATE TABLE "endgame_challenges" (
	"challenge_id" text PRIMARY KEY NOT NULL,
	"material_family" text NOT NULL,
	"normalized_fen" text NOT NULL,
	"objective" text NOT NULL,
	"side_to_train" text NOT NULL,
	"wdl" integer NOT NULL,
	"dtz" integer NOT NULL,
	"optimal_move_count" integer,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "endgame_progress" (
	"user_id" text NOT NULL,
	"challenge_id" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"solved" integer DEFAULT 0 NOT NULL,
	"first_attempted_at" bigint NOT NULL,
	"last_attempted_at" bigint NOT NULL,
	"last_result" text NOT NULL,
	CONSTRAINT "endgame_progress_user_id_challenge_id_pk" PRIMARY KEY("user_id","challenge_id")
);
--> statement-breakpoint
CREATE TABLE "hanging_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"run_id" text NOT NULL,
	"exercise_id" text NOT NULL,
	"selected_squares" text NOT NULL,
	"result" text NOT NULL,
	"duration_ms" integer,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hanging_exercises" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"fen" text NOT NULL,
	"payload" text NOT NULL,
	"answer" text NOT NULL,
	"puzzle_rating" integer DEFAULT 1500 NOT NULL,
	"puzzle_deviation" real DEFAULT 0 NOT NULL,
	"served_at" bigint NOT NULL,
	"solved_at" bigint,
	"wrong_attempts" integer DEFAULT 0 NOT NULL,
	"gave_up_at" bigint
);
--> statement-breakpoint
CREATE TABLE "hanging_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"started_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
CREATE TABLE "lichess_dashboard" (
	"user_id" text NOT NULL,
	"days" integer NOT NULL,
	"payload" text NOT NULL,
	"fetched_at" bigint NOT NULL,
	CONSTRAINT "lichess_dashboard_user_id_days_pk" PRIMARY KEY("user_id","days")
);
--> statement-breakpoint
CREATE TABLE "lichess_puzzle_rating" (
	"user_id" text PRIMARY KEY NOT NULL,
	"rating" integer NOT NULL,
	"fetched_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lichess_submissions" (
	"attempt_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"run_id" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"needs_reconnect" integer DEFAULT 0 NOT NULL,
	"submitted_at" bigint,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_states" (
	"state" text PRIMARY KEY NOT NULL,
	"code_verifier" text NOT NULL,
	"redirect_to" text,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "puzzle_themes" (
	"puzzle_id" text NOT NULL,
	"theme" text NOT NULL,
	CONSTRAINT "puzzle_themes_puzzle_id_theme_pk" PRIMARY KEY("puzzle_id","theme")
);
--> statement-breakpoint
CREATE TABLE "puzzles" (
	"id" text PRIMARY KEY NOT NULL,
	"fen" text NOT NULL,
	"moves" text NOT NULL,
	"rating" integer NOT NULL,
	"rating_deviation" integer DEFAULT 0 NOT NULL,
	"popularity" integer,
	"plays" integer,
	"game_url" text,
	"opening_tags" text
);
--> statement-breakpoint
CREATE TABLE "review_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"started_at" bigint NOT NULL,
	"duration_ms" integer NOT NULL,
	"result" text NOT NULL,
	"moves_played" integer DEFAULT 0 NOT NULL,
	"failed_at_move" integer,
	"first_move_ms" integer,
	"first_move_time_ms" integer,
	"time_to_first_move_ms" integer,
	"pre_first_move_ms" integer,
	"pre_first_move_time_ms" integer,
	"calculation_ms" integer,
	"calculation_time_ms" integer,
	"hidden_ply" integer,
	"hidden_ply_count" integer,
	"hidden_plies" integer,
	"time_limit_violated" integer,
	"timed_out" integer,
	"solution_length" integer
);
--> statement-breakpoint
CREATE TABLE "review_cards" (
	"user_id" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"due_at" bigint NOT NULL,
	"interval_days" real DEFAULT 0 NOT NULL,
	"ease" real DEFAULT 2.5 NOT NULL,
	"reps" integer DEFAULT 0 NOT NULL,
	"lapses" integer DEFAULT 0 NOT NULL,
	"last_result" text,
	"last_reviewed_at" bigint,
	"created_at" bigint NOT NULL,
	CONSTRAINT "review_cards_user_id_puzzle_id_pk" PRIMARY KEY("user_id","puzzle_id")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" text PRIMARY KEY NOT NULL,
	"set_id" text NOT NULL,
	"user_id" text NOT NULL,
	"seed" text NOT NULL,
	"status" text NOT NULL,
	"started_at" bigint NOT NULL,
	"finished_at" bigint,
	"report" text
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "set_puzzles" (
	"set_id" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "set_puzzles_set_id_puzzle_id_pk" PRIMARY KEY("set_id","puzzle_id")
);
--> statement-breakpoint
CREATE TABLE "sets" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"themes" text NOT NULL,
	"rating_min" integer NOT NULL,
	"rating_max" integer NOT NULL,
	"puzzle_count" integer NOT NULL,
	"repetitions" integer NOT NULL,
	"mode" text DEFAULT 'normal' NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "solve_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"started_at" bigint NOT NULL,
	"duration_ms" integer NOT NULL,
	"result" text NOT NULL,
	"moves_played" integer DEFAULT 0 NOT NULL,
	"failed_at_move" integer,
	"first_move_ms" integer,
	"first_move_time_ms" integer,
	"time_to_first_move_ms" integer,
	"pre_first_move_ms" integer,
	"pre_first_move_time_ms" integer,
	"calculation_ms" integer,
	"calculation_time_ms" integer,
	"hidden_ply" integer,
	"hidden_ply_count" integer,
	"hidden_plies" integer,
	"time_limit_violated" integer,
	"timed_out" integer,
	"solution_length" integer
);
--> statement-breakpoint
CREATE TABLE "solve_session_items" (
	"session_id" text NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"puzzle_id" text NOT NULL,
	"completed_at" bigint,
	"result" text,
	CONSTRAINT "solve_session_items_session_id_position_pk" PRIMARY KEY("session_id","position")
);
--> statement-breakpoint
CREATE TABLE "solve_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"selection" text NOT NULL,
	"mode" text NOT NULL,
	"puzzle_rating" integer,
	"rating_min" integer,
	"rating_max" integer,
	"focus_themes" text,
	"created_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"token_expires_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_app_rating_events_user" ON "app_rating_events" USING btree ("user_id","played_at","id");--> statement-breakpoint
CREATE INDEX "idx_app_rating_events_user_skill" ON "app_rating_events" USING btree ("user_id","skill_type","played_at","id");--> statement-breakpoint
CREATE INDEX "idx_app_rating_events_user_module" ON "app_rating_events" USING btree ("user_id","module","played_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_app_rating_events_dedupe" ON "app_rating_events" USING btree ("dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "attacked_exercises_run_position" ON "attacked_exercises" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "idx_attacked_exercises_run" ON "attacked_exercises" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "idx_attacked_runs_user" ON "attacked_runs" USING btree ("user_id","status","score");--> statement-breakpoint
CREATE INDEX "idx_attempts_run" ON "attempts" USING btree ("run_id","round");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_attempts_unique" ON "attempts" USING btree ("run_id","puzzle_id","round");--> statement-breakpoint
CREATE INDEX "idx_daily_plan_attempts_user" ON "daily_plan_attempts" USING btree ("user_id","plan_date");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_plan_hanging_exercises_user_date_id" ON "daily_plan_hanging_exercises" USING btree ("user_id","plan_date","id");--> statement-breakpoint
CREATE INDEX "idx_daily_plan_hanging_user_date" ON "daily_plan_hanging_exercises" USING btree ("user_id","plan_date");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_plan_items_user_date_puzzle" ON "daily_plan_items" USING btree ("user_id","plan_date","puzzle_id");--> statement-breakpoint
CREATE INDEX "idx_daily_plan_items_plan" ON "daily_plan_items" USING btree ("user_id","plan_date","position");--> statement-breakpoint
CREATE INDEX "idx_endgame_attempt_receipts_user" ON "endgame_attempt_receipts" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_endgame_attempts_user" ON "endgame_attempts" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_endgame_attempts_challenge" ON "endgame_attempts" USING btree ("user_id","challenge_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_hanging_attempts_user" ON "hanging_attempts" USING btree ("user_id","exercise_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hanging_exercises_run_position" ON "hanging_exercises" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "idx_hanging_exercises_run" ON "hanging_exercises" USING btree ("run_id","position");--> statement-breakpoint
CREATE INDEX "idx_hanging_runs_user" ON "hanging_runs" USING btree ("user_id","status","score");--> statement-breakpoint
CREATE INDEX "idx_lichess_submissions_user" ON "lichess_submissions" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "idx_lichess_submissions_run" ON "lichess_submissions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_puzzle_themes_theme" ON "puzzle_themes" USING btree ("theme");--> statement-breakpoint
CREATE INDEX "idx_puzzles_rating" ON "puzzles" USING btree ("rating");--> statement-breakpoint
CREATE INDEX "idx_review_attempts_user" ON "review_attempts" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_review_cards_due" ON "review_cards" USING btree ("user_id","due_at");--> statement-breakpoint
CREATE INDEX "idx_runs_user" ON "runs" USING btree ("user_id","set_id");--> statement-breakpoint
CREATE INDEX "idx_sessions_user" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_set_puzzles_set" ON "set_puzzles" USING btree ("set_id","position");--> statement-breakpoint
CREATE INDEX "idx_sets_user" ON "sets" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_solve_attempts_session" ON "solve_attempts" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_solve_attempts_user" ON "solve_attempts" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "solve_session_items_session_puzzle" ON "solve_session_items" USING btree ("session_id","puzzle_id");--> statement-breakpoint
CREATE INDEX "idx_solve_sessions_user" ON "solve_sessions" USING btree ("user_id","created_at");