# Common tasks. Needs Go 1.26+, Node 22.22+/24.15+, and Docker for the database.
.PHONY: build web server dev-db test test-server test-web demo clean

build: web server ## production binary with the web app embedded -> ./cashflow

web:
	cd web && npm ci && npx ng build --configuration production
	rm -rf server/web/dist/* && cp -r web/dist/web/browser/. server/web/dist/

server:
	cd server && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ../cashflow .

dev-db:
	docker compose up -d db

test: test-server test-web

# API integration tests run only with TEST_DATABASE_URL set to a throwaway database (its schema is wiped).
test-server:
	cd server && go vet ./... && go test ./...

test-web:
	cd web && npm test

demo: ## static demo build (in-browser fake API) -> web/dist/web/browser
	cd web && npx ng build --configuration production,demo

clean:
	rm -rf cashflow web/dist web/.angular
	find server/web/dist -mindepth 1 ! -name .gitkeep -delete
