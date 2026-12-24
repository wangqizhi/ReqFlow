package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/egoist/mygo"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"reqflow/mygo/backendgo"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed all:frontend
var frontend embed.FS

//go:embed ui-smoke.js
var uiSmokeScript string
var appVersion = "2.0.0"

type ReqFlow struct{ backend *backendgo.Backend }

func (r *ReqFlow) Invoke(ctx context.Context, channel string, args []any) (any, error) {
	return r.backend.Invoke(ctx, channel, args)
}
func main() {
	code, err := run()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		if len(os.Args) <= 1 {
			showStartupError(err.Error())
		}
		code = 1
	}
	if code != 0 {
		os.Exit(code)
	}
}
func run() (int, error) {
	if len(os.Args) == 2 && os.Args[1] == "--check-notification-icon" {
		report, err := checkNotificationIcon()
		if err != nil {
			return 1, err
		}
		return 0, json.NewEncoder(os.Stdout).Encode(report)
	}
	exe, err := os.Executable()
	if err != nil {
		return 1, err
	}
	appDir := filepath.Dir(exe)
	if value := os.Getenv("REQFLOW_APP_DIR"); value != "" {
		appDir = value
	}
	dataDir, err := resolveDataDir(appDir)
	if err != nil {
		return 1, err
	}
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "--cli" {
		return backendgo.RunCLI(args[1:], appVersion, dataDir, os.Stdout), nil
	}
	// REQ-237：同步服务端独立入口命令（server run / install / token 等），与桌面 GUI 互不影响。
	if len(args) > 0 && args[0] == "server" {
		return backendgo.RunServerCLI(args[1:], appVersion, os.Stdout), nil
	}
	if len(args) > 0 && args[0] == "--smoke-ui" {
		isolated, e := os.MkdirTemp("", "reqflow-smoke-")
		if e != nil {
			return 1, e
		}
		defer os.RemoveAll(isolated)
		if os.Getenv("REQFLOW_DATA_DIR") == "" {
			dataDir = filepath.Join(isolated, "data")
		}
		if os.Getenv("REQFLOW_WEBVIEW_DIR") == "" {
			_ = os.Setenv("REQFLOW_WEBVIEW_DIR", filepath.Join(isolated, "webview"))
		}
	}
	backend := backendgo.NewBackend(dataDir, appDir, appVersion)
	// An explicit local harness exercises the compiled Go backend without a GUI.
	if len(args) > 0 && args[0] == "--test-invoke" {
		decoder := json.NewDecoder(os.Stdin)
		encoder := json.NewEncoder(os.Stdout)
		for {
			var request struct {
				Channel string `json:"channel"`
				Args    []any  `json:"args"`
			}
			if e := decoder.Decode(&request); e != nil {
				break
			}
			result, e := backend.Invoke(context.Background(), request.Channel, request.Args)
			if e != nil {
				result = map[string]any{"ok": false, "error": e.Error()}
			}
			if e := encoder.Encode(result); e != nil {
				return 1, e
			}
		}
		return 0, nil
	}
	if len(args) > 0 && args[0] == "--smoke" {
		report := map[string]any{"ok": true, "backend": "go", "version": appVersion}
		for _, channel := range []string{"workspace:get", "ai:settings:get", "storage:status"} {
			value, e := backend.Invoke(context.Background(), channel, []any{})
			m, _ := value.(map[string]any)
			valid := e == nil && m["ok"] == true
			report[channel] = valid
			if !valid {
				report["ok"] = false
			}
			if channel == "workspace:get" {
				state, _ := m["state"].(map[string]any)
				ps, _ := state["projects"].([]any)
				report["projects"] = len(ps)
			}
		}
		_ = json.NewEncoder(os.Stdout).Encode(report)
		if report["ok"] != true {
			return 1, errors.New("Go backend smoke failed")
		}
		return 0, nil
	}
	var reportPath string
	if len(args) > 1 && args[0] == "--smoke-ui" {
		reportPath = args[1]
	}
	unregister, err := registerDesktopInstance(backend.Workspace.DataFile())
	if err != nil {
		return 1, err
	}
	defer unregister()
	logDir := filepath.Join(dataDir, "logs")
	_ = os.MkdirAll(logDir, 0700)
	if file, e := os.OpenFile(filepath.Join(logDir, "reqflow.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600); e == nil {
		defer file.Close()
		log.SetOutput(file)
	}
	mygo.App.SetName("ReqFlow")
	mygo.App.SetVersion(appVersion)
	webviewDir := os.Getenv("REQFLOW_WEBVIEW_DIR")
	if webviewDir != "" {
		// MyGO v0.4.8's Windows backend reads LOCALAPPDATA directly when creating
		// its WebView2 environment; PathUserData only moves window-state.json.
		// This process-local override makes the test's browser profile isolated too.
		if e := os.Setenv("LOCALAPPDATA", webviewDir); e != nil {
			return 1, e
		}
	}
	if webviewDir == "" {
		webviewDir = filepath.Join(dataDir, "webview2")
	}
	mygo.App.SetPath(mygo.PathUserData, webviewDir)
	assets, e := fs.Sub(frontend, "frontend")
	if e != nil {
		return 1, e
	}
	mygo.SetFrontend(assets)
	mygo.Bind(&ReqFlow{backend: backend})
	native := &nativeHost{terminalClosed: backend.AgentTerminalWindowClosed}
	backend.Native = native.call
	backend.StartAI()
	defer backend.StopAI()
	// REQ-239：开机自动连接已配置的 Server Agent，并定期同步关联项目。
	backend.StartServerAgents()
	defer backend.StopServerAgents()
	shutdownApproved := reportPath != ""
	var checkingClose atomic.Bool
	requestClose := func(confirmed, stopPublish bool) {
		if !checkingClose.CompareAndSwap(false, true) {
			return
		}
		go func() {
			defer checkingClose.Store(false)
			detail := map[string]any{}
			other := otherDesktopInstance(backend.Workspace.DataFile())
			if other && backend.HasRunningAgentTasks() {
				detail["error"] = "此窗口承载正在执行的 Agent 终端，请关闭另一个空闲窗口，或等待任务完成后关闭。"
			} else if !confirmed && !other {
				actions, err := backend.Workspace.ActiveExecutionActions()
				if err != nil {
					detail["error"] = "无法检查执行中任务，已取消关闭：" + err.Error()
				} else if len(actions) > 0 {
					detail["tasks"] = len(actions)
				}
			}
			if len(detail) == 0 {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				publishes, err := backend.PreparePublishShutdown(ctx, stopPublish)
				cancel()
				switch {
				case err != nil:
					detail["error"] = err.Error()
				case publishes > 0:
					detail["publishes"] = publishes
				default:
					mygo.RunOnMain(func() {
						shutdownApproved = true
						backend.BeginShutdown()
					})
					mygo.App.Quit()
					return
				}
			} else if detail["tasks"] != nil {
				detail["publishes"] = backend.ActivePublishes()
			}
			if w := native.window.Load(); w != nil {
				raw, _ := json.Marshal(detail)
				w.Show()
				w.Focus()
				if _, err := w.Page().Eval("window.dispatchEvent(new CustomEvent('reqflow-close-request', {detail:" + string(raw) + "}))"); err != nil {
					log.Printf("显示关闭确认失败：%v", err)
				}
			}
		}()
	}
	native.confirmClose = func(stopPublish bool) { requestClose(true, stopPublish) }
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		// The smoke runner uses an isolated workspace and must report failures without
		// waiting for an interactive shutdown confirmation over its fixture claims.
		if reportPath != "" {
			shutdownApproved = true
			return
		}
		// 关闭确认只处理一次；更新流程确认后直接退出，避免重复弹出任务提示（REQ-285）。
		if shutdownApproved {
			return
		}
		if backend.UpdateInstallConfirmed() {
			shutdownApproved = true
			backend.BeginShutdown()
			return
		}
		e.PreventDefault()
		requestClose(false, false)
	})
	mygo.App.WhenReady(func() {
		// REQ-144：多屏环境下按鼠标所在屏幕居中启动（省略 X/Y 时 mygo 固定在主屏居中）
		area := mygo.Screen.DisplayNearestPoint(mygo.Screen.CursorScreenPoint()).WorkArea
		const minimumWidth, minimumHeight = 760, 560
		windowWidth := max(minimumWidth, min(1440, area.Width))
		windowHeight := max(minimumHeight, min(900, area.Height))
		w := mygo.NewWindow(mygo.WindowOptions{Title: "ReqFlow · 需求流", Width: windowWidth, Height: windowHeight,
			X: area.X + (area.Width-windowWidth)/2, Y: area.Y + (area.Height-windowHeight)/2,
			MinWidth: minimumWidth, MinHeight: minimumHeight,
			Frameless: true, URL: "/", BackgroundColor: "#f5f4f1", Page: mygo.PageOptions{DevTools: mygo.DevToolsDisabled, PreloadScript: desktopPreload}})
		if icon, e := fs.ReadFile(assets, "app-icon.png"); e == nil {
			_ = w.SetIcon(icon)
		}
		native.window.Store(w)
		w.OnClose(func(e *mygo.CloseEvent) {
			if !shutdownApproved {
				e.PreventDefault()
				go mygo.App.Quit()
			}
		})
		w.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
			if !localNavigation(e.URL) {
				e.PreventDefault()
				if allowedExternal(e.URL) {
					go mygo.Shell.OpenExternal(e.URL)
				}
			}
		})
		w.Page().SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
			if allowedExternal(req.URL) {
				go mygo.Shell.OpenExternal(req.URL)
			}
			return nil
		})
		var once sync.Once
		if reportPath != "" {
			w.Page().OnDOMReady(func() { once.Do(func() { go smokeUI(w, reportPath, native) }) })
			go func() {
				time.Sleep(45 * time.Second)
				once.Do(func() {
					_ = writeReport(reportPath, map[string]any{"ok": false, "error": "frontend DOM ready timeout"})
					mygo.App.Quit()
				})
			}()
		}
	})
	mygo.App.OnWindowAllClosed(func() { mygo.App.Quit() })
	return 0, mygo.App.Run()
}
func writeReport(path string, value any) error {
	raw, e := json.MarshalIndent(value, "", "  ")
	if e != nil {
		return e
	}
	return os.WriteFile(path, raw, 0600)
}

// maximizeTerminalCheck samples the terminal veil from inside the detached
// window while the native window is maximized, and reports a failed check when
// the page cannot be evaluated.
func maximizeTerminalCheck(ctx context.Context, child *mygo.Window) any {
	result := make(chan any, 1)
	go func() {
		value, err := child.Page().EvalContext(ctx, `(async()=>{
          const veilEl=()=>document.querySelector('.publish-terminal-body > .terminal-loading');
          const veilVisible=()=>{const el=veilEl();return !!el&&getComputedStyle(el).visibility==='visible'&&getComputedStyle(el).opacity!=='0';};
          const contentHidden=()=>getComputedStyle(document.querySelector('.publish-terminal-content')).visibility==='hidden';
          let sawVeil=false,covered=true;
          const end=Date.now()+2500;
          while(Date.now()<end){
            const el=veilEl();
            if(veilVisible())sawVeil=true;
            // When the veil is explicitly held opaque (inline opacity 1) the old
            // canvas must stay hidden; the short fade-out only follows the final paint.
            if(el&&el.style.opacity==='1'&&getComputedStyle(el).visibility==='visible'&&!contentHidden())covered=false;
            await new Promise(r=>setTimeout(r,16));
          }
          const settled=!veilVisible()&&!contentHidden();
          return {ok:sawVeil&&covered&&settled&&!!document.querySelector('.terminal-tabs [role="tab"][aria-selected="true"]'),sawVeil,covered,settled,tabs:document.querySelectorAll('.terminal-tabs [role="tab"]').length};
        })()`)
		if err != nil {
			result <- map[string]any{"ok": false, "error": err.Error()}
			return
		}
		result <- value
	}()
	time.Sleep(250 * time.Millisecond)
	child.Maximize()
	return <-result
}

func smokeUI(w *mygo.Window, path string, native *nativeHost) {
	// The smoke script grew with the terminal checks; keep one deadline for all stages
	// so slower machines still reach the compact and surface layouts.
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	versionJSON, _ := json.Marshal(appVersion)
	script := strings.ReplaceAll(uiSmokeScript, "__REQFLOW_VERSION__", string(versionJSON))
	script = strings.ReplaceAll(script, "__REQFLOW_INTERACTIONS__", fmt.Sprint(os.Getenv("REQFLOW_UI_INTERACTIONS") == "1"))
	aiOnly := os.Getenv("REQFLOW_UI_AI_ONLY") == "1"
	script = strings.ReplaceAll(script, "__REQFLOW_AI_ONLY__", fmt.Sprint(aiOnly))
	chatOnly := os.Getenv("REQFLOW_UI_CHAT_ONLY") == "1"
	script = strings.ReplaceAll(script, "__REQFLOW_CHAT_ONLY__", fmt.Sprint(chatOnly))
	result, err := w.Page().EvalContext(ctx, script)
	if err != nil {
		result = map[string]any{"ok": false, "error": err.Error()}
	}
	if chatOnly {
		_ = writeReport(path, result)
		mygo.App.Quit()
		return
	}
	if aiOnly {
		checkAIWorkspaceLayouts(ctx, w, path, result, native)
		mygo.App.Quit()
		return
	}
	if os.Getenv("REQFLOW_UI_INTERACTIONS") == "1" {
		check := map[string]any{"ok": false}
		project, projectErr := w.Page().EvalContext(ctx, `(async()=>{const r=await window.mygo.call('ReqFlow.Invoke','workspace:get',[]);return r.state.projects.find(p=>p.name==='发布终端UI检查')?.id || '';})()`)
		if projectErr == nil {
			id, _ := project.(string)
			if id != "" {
				_, openErr := native.call("browser.open", []any{id})
				var child *mygo.Window
				var ready chan struct{}
				mygo.RunOnMain(func() { child = native.browsers[id]; ready = native.browserReady[id] })
				if ready != nil {
					select {
					case <-ready:
					case <-time.After(10 * time.Second):
					}
				}
				if openErr == nil && child != nil {
					script := `(async()=>{const until=Date.now()+10000; while(!document.querySelector('.fb')) { if(Date.now()>until) return {ok:false,error:'browser load timeout'}; await new Promise(r=>setTimeout(r,50)); } const b=document.querySelector('[aria-label="最大化浏览窗口"]'); const dir=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='关联目录设置'); if(!b||!dir)return {ok:false,error:'browser controls missing'}; dir.click(); await new Promise(r=>setTimeout(r,100)); const d=document.querySelector('.directory-settings'); return {ok:!!d && d.getBoundingClientRect().bottom<=innerHeight};})()`
					if result, err := child.Page().EvalContext(ctx, script); err == nil {
						if value, ok := result.(map[string]any); ok {
							check = value
						}
					} else {
						check["error"] = err.Error()
					}
					_, _ = native.call("browser.maximize", []any{id})
					_, _ = native.call("browser.close", []any{id})
				} else if openErr != nil {
					check["error"] = openErr.Error()
				}
			}
		} else {
			check["error"] = projectErr.Error()
		}
		if report, ok := result.(map[string]any); ok {
			if checks, ok := report["checks"].(map[string]any); ok {
				checks["directorySettings"] = check
			}
			if check["ok"] != true {
				report["ok"] = false
			}
		}
	}
	if os.Getenv("REQFLOW_UI_NOTIFICATION") == "1" {
		check := checkNotificationDelivery(w)
		if report, ok := result.(map[string]any); ok {
			report["notification"] = check
			if check["ok"] != true {
				report["ok"] = false
			}
		}
	}
	if e := writeReport(path, result); e != nil {
		log.Printf("write UI smoke report: %v", e)
	}
	if os.Getenv("REQFLOW_UI_INTERACTIONS") == "1" {
		if png, e := w.CapturePage(); e == nil {
			_ = os.WriteFile(path+".png", png, 0600)
		}
		w.SetSize(1440, 720)
		time.Sleep(150 * time.Millisecond)
		compact, e := w.Page().EvalContext(ctx, `(()=>{const buttons=[...document.querySelectorAll('.editor-footer button')];return {ok:buttons.length===2&&buttons.every(button=>button.getBoundingClientRect().bottom<innerHeight),height:innerHeight};})()`)
		if e != nil {
			compact = map[string]any{"ok": false, "error": e.Error()}
		}
		_ = writeReport(path+".compact.json", compact)
		if png, e := w.CapturePage(); e == nil {
			_ = os.WriteFile(path+".compact.png", png, 0600)
		}
		schedule, e := w.Page().EvalContext(ctx, `(async()=>{
          const waitFor=async predicate=>{const end=Date.now()+5000;while(!predicate()){if(Date.now()>end)throw Error('Compact layout timeout');await new Promise(r=>setTimeout(r,40));}};
          await waitFor(()=>!document.querySelector('.requirement-dialog [aria-label="关闭"]')?.disabled);
          document.querySelector('.requirement-dialog [aria-label="关闭"]')?.click();
          await waitFor(()=>!document.querySelector('.overlay'));
          [...document.querySelectorAll('.navtab')].find(b=>b.textContent.startsWith('排期')).click();
          await waitFor(()=>document.querySelector('.workspace-toolbar'));
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const panel=document.querySelector('.workspace-toolbar');const buttons=[...panel.querySelectorAll('button')];
          const filters=panel.querySelector('.workspace-filters').getBoundingClientRect(),actions=panel.querySelector('.workspace-actions').getBoundingClientRect();
          const oneRow=actions.top<filters.bottom&&filters.top<actions.bottom;
          return {ok:oneRow&&panel.getBoundingClientRect().top>=document.querySelector('.list-scroll').getBoundingClientRect().bottom&&buttons.every(b=>b.getBoundingClientRect().bottom<=innerHeight)&&!document.querySelector('.page-foot')&&!document.querySelector('.overlay'),height:innerHeight,width:innerWidth,oneRow,bottom:panel.getBoundingClientRect().bottom};
        })()`)
		if e != nil {
			schedule = map[string]any{"ok": false, "error": e.Error()}
		}
		_ = writeReport(path+".schedule.json", schedule)
		if png, e := w.CapturePage(); e == nil {
			_ = os.WriteFile(path+".schedule.png", png, 0600)
		}
		// Capture the changed surfaces at the standard and lower window height.
		for _, height := range []int{900, 720} {
			w.SetSize(1440, height)
			time.Sleep(150 * time.Millisecond)
			for _, phase := range []string{"需求池", "排期"} {
				phaseJSON, _ := json.Marshal(phase)
				check, err := w.Page().EvalContext(ctx, `window.__reqflowCheckCardOverflow(`+string(phaseJSON)+`)`)
				if err != nil {
					check = map[string]any{"ok": false, "error": err.Error()}
				}
				name := "pool"
				if phase == "排期" {
					name = "schedule"
				}
				suffix := fmt.Sprintf(".card-%s-%d", name, height)
				_ = writeReport(path+suffix+".json", check)
				if png, err := w.CapturePage(); err == nil {
					_ = os.WriteFile(path+suffix+".png", png, 0600)
				}
			}
			for _, surface := range []string{"terminal", "sidebar", "stats", "milestones", "directory"} {
				code := `(async()=>{
                  const pause=()=>new Promise(r=>setTimeout(r,100));
                  const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
                  document.querySelectorAll('.sidebar-fixture').forEach(el=>el.remove());
                  if(SURFACE==='terminal') {
                    await window.__reqflowShowTerminal();await pause();
                    const dock=[...document.querySelectorAll('.publish-terminal')].find(el=>el.getBoundingClientRect().height>0),rect=dock.getBoundingClientRect();
                    const main=document.querySelector('.main').getBoundingClientRect();
                    return {ok:Math.abs(rect.bottom-innerHeight)<1&&main.bottom<=rect.top+1&&rect.height>=160&&!!dock.querySelector('.xterm')&&dock.scrollWidth===dock.clientWidth,height:innerHeight};
                  }
                  if(SURFACE==='sidebar') {
                    await window.__reqflowHideTerminal();
                    const nav=document.querySelector('.side-project-scroll');
                    for(let i=0;i<35;i++){const row=document.createElement('button');row.className='side-project sidebar-fixture';row.textContent='滚动检查项目 '+(i+1);nav.appendChild(row);}
                    const section=document.querySelector('.side-project-section').getBoundingClientRect();
                    const side=document.querySelector('.side').getBoundingClientRect();
                    const add=document.querySelector('.side-project-section > .side-project.add');const before=add.getBoundingClientRect();
                    nav.scrollTop=nav.scrollHeight;const reachable=nav.scrollTop>0;const after=add.getBoundingClientRect();nav.scrollTop=0;
                    return {ok:section.height<=side.height/2+1&&nav.scrollHeight>nav.clientHeight&&reachable&&before.top===after.top&&after.bottom<=section.bottom&&after.top>=nav.getBoundingClientRect().bottom&&document.querySelector('.side-foot').getBoundingClientRect().bottom<=innerHeight,height:innerHeight};
                  }
                  button('数据看板').click();await pause();
                  if(SURFACE==='stats') {
                    const page=document.querySelector('.stats-page');
                    const first=page.querySelector('.stats-tabs [role="tab"]');
                    const defaultTokens=first.textContent==='Token 消耗'&&first.getAttribute('aria-selected')==='true';
                    button('需求趋势').click(); await pause();
                    const calendar=page.querySelector('.activity-calendar');
                    const rect=page.getBoundingClientRect();
                    const layout=rect.bottom<=innerHeight+1&&page.scrollWidth===page.clientWidth&&calendar.querySelectorAll('button.activity-day').length===365;
                    button('Token 消耗').click(); await pause();
                    const typeFilter=page.querySelector('[aria-label="Token 消耗类型"]');
                    const select=text=>[...typeFilter.querySelectorAll('button')].find(b=>b.textContent===text);
                    select('新建需求').click();
                    const end=Date.now()+5000;
                    while(!page.querySelector('.token-ranking')?.textContent.includes('reqflow-creation-ui')&&Date.now()<end) await new Promise(r=>setTimeout(r,40));
                    const creationVisible=page.querySelector('.token-ranking')?.textContent.includes('reqflow-creation-ui')&&select('新建需求').getAttribute('aria-pressed')==='true';
                    const model=page.querySelector('.token-models [title="reqflow-creation-ui"]');
                    model.click(); await pause();
                    const hidden=model.getAttribute('aria-pressed')==='false'&&!page.querySelector('.token-ranking')?.textContent.includes('reqflow-creation-ui');
                    model.click(); await pause();
                    const toggled=hidden&&page.querySelector('.token-ranking')?.textContent.includes('reqflow-creation-ui');
                    select('需求实现').click();
                    await pause();
                    const excludesCreation=!page.querySelector('.token-ranking')?.textContent.includes('reqflow-creation-ui');
                    button('需求趋势').click(); await pause();
                    return {ok:defaultTokens&&toggled&&layout&&creationVisible&&excludesCreation,defaultTokens,toggled,layout,creationVisible,excludesCreation,height:innerHeight};
                  }
                  if(SURFACE==='milestones') {
                    // REQ-190：点击项目切换到 Git 里程碑视图，时间轴与卡片不得横向溢出。
                    const tag=[...document.querySelectorAll('.stats-project-tags .tag-btn')].find(b=>b.textContent.trim()!=='全部');
                    if(!tag) return {ok:false,error:'no project tag',height:innerHeight};
                    tag.click();
                    await pause();
                    if(document.querySelector('.milestone-view')||tag.getAttribute('aria-pressed')!=='true') return {ok:false,error:'project filter navigated instead of filtering',height:innerHeight};
                    button('项目分布').click(); await pause();
                    const link=document.querySelector('.stats-project-link');
                    if(!link) return {ok:false,error:'no project milestone link',height:innerHeight};
                    link.click();
                    const end=Date.now()+4000;
                    while(!document.querySelector('.milestone-view')&&Date.now()<end) await new Promise(r=>setTimeout(r,40));
                    const view=document.querySelector('.milestone-view');
                    if(!view) return {ok:false,error:'milestone view missing',height:innerHeight};
                    const ready=Date.now()+5000;
                    while(view.querySelector('.milestone-loading')&&Date.now()<ready) await new Promise(r=>setTimeout(r,40));
                    await pause();
                    const page=document.querySelector('.stats-page');
                    return {ok:view.scrollWidth===view.clientWidth&&page.scrollWidth===page.clientWidth&&view.querySelectorAll('.milestone-stat').length===4&&view.querySelector('.milestone-hero').scrollWidth<=view.clientWidth+1&&[...view.querySelectorAll('.milestone-card')].every(card=>card.scrollWidth<=card.clientWidth+1),height:innerHeight,cards:view.querySelectorAll('.milestone-card').length};
                  }
                  button('返回项目').click(); await pause();
                  return {ok:true,height:innerHeight}; // 独立窗口布局在上方单独验证

                })()`
				code = strings.ReplaceAll(code, "SURFACE", fmt.Sprintf("%q", surface))
				report, err := w.Page().EvalContext(ctx, code)
				if err != nil {
					report = map[string]any{"ok": false, "error": err.Error()}
				}
				name := fmt.Sprintf("%s.%s-%d", path, surface, height)
				_ = writeReport(name+".json", report)
				if png, err := w.CapturePage(); err == nil {
					_ = os.WriteFile(name+".png", png, 0600)
				}
				if surface == "terminal" {
					value, err := w.Page().EvalContext(ctx, `(async()=>{const selector='.terminal-tab-panel[aria-label="发布"] .publish-terminal';const dock=document.querySelector(selector);const id=dock.dataset.runId;dock.querySelector('[aria-label="在独立窗口打开终端"]').click();const end=Date.now()+5000;while(document.querySelector(selector)){if(Date.now()>end)throw Error('Terminal did not detach');await new Promise(r=>setTimeout(r,30));}return id;})()`)
					id, _ := value.(string)
					var child *mygo.Window
					var ready chan struct{}
					mygo.RunOnMain(func() { child = native.terminals[id]; ready = native.terminalReady[id] })
					detached := any(map[string]any{"ok": false, "error": fmt.Sprint(err)})
					if child != nil {
						select {
						case <-ready:
						case <-ctx.Done():
						}
						child.SetSize(1000, 400)
						detached, err = child.Page().EvalContext(ctx, `(async()=>{const end=Date.now()+5000;while(!document.querySelector('.xterm')?.textContent.includes('stream-last')){if(Date.now()>end)throw Error('Detached terminal output timeout');await new Promise(r=>setTimeout(r,30));}const dock=[...document.querySelectorAll('.publish-terminal')].find(el=>el.getBoundingClientRect().height>0),rect=dock.getBoundingClientRect();return {ok:!document.querySelector('.side')&&!document.querySelector('.terminal-spinner')&&!!document.querySelector('.terminal-elapsed')&&dock.querySelector('[role="status"]').textContent==='发布完成'&&Math.abs(rect.height-innerHeight)<1&&Math.abs(rect.width-innerWidth)<1};})()`)
						if err != nil {
							detached = map[string]any{"ok": false, "error": err.Error()}
						} else if report, ok := detached.(map[string]any); ok {
							// Exercise the native maximize path: the veil must cover the
							// terminal for the whole resize and content may only return
							// after xterm has painted at the settled size.
							if check := maximizeTerminalCheck(ctx, child); check != nil {
								report["maximize"] = check
								if value, ok := check.(map[string]any); !ok || value["ok"] != true {
									report["ok"] = false
								}
							}
						}
						if png, err := child.CapturePage(); err == nil {
							_ = os.WriteFile(fmt.Sprintf("%s.detached-%d.png", path, height), png, 0600)
						}
						child.Close()
					}
					_ = writeReport(fmt.Sprintf("%s.detached-%d.json", path, height), detached)
					_, _ = w.Page().EvalContext(ctx, `(async()=>{const end=Date.now()+3000;while(!document.querySelector('.terminal-tab-panel[aria-label="发布"] .publish-terminal')){if(Date.now()>end)throw Error('Terminal did not reattach');await new Promise(r=>setTimeout(r,30));}})()`)
				}

			}
			for _, surface := range []string{"projects", "guide", "ssh", "project-import"} {
				code := `(async()=>{
                  document.querySelector('.overlay')?.click();
                  await new Promise(r=>setTimeout(r,80));
                  const projects=SURFACE==='projects',ssh=SURFACE==='ssh',importing=SURFACE==='project-import';
                  const trigger=projects?document.querySelector('[aria-label="管理项目"]'):[...document.querySelectorAll('button')].find(b=>b.textContent===(ssh||importing?'新建项目':'编辑设置'));
                  trigger.click();await new Promise(r=>setTimeout(r,100));
                  if(importing){
                    const choice=[...document.querySelectorAll('button')].find(b=>b.textContent==='导入项目');
                    if(!choice||![...document.querySelectorAll('button')].some(b=>b.textContent==='从本地创建'))throw Error('Missing project creation choices');
                    choice.click();await new Promise(r=>setTimeout(r,80));
                    const dialog=document.querySelector('.dialog'),rect=dialog.getBoundingClientRect();
                    const action=[...dialog.querySelectorAll('button')].find(b=>b.textContent==='导入并创建项目');
                    action.scrollIntoView({block:'nearest'});
                    const button=action.getBoundingClientRect();
                    return {ok:rect.top>=0&&rect.bottom<=innerHeight+1&&button.top>=0&&button.bottom<=innerHeight+1&&action.disabled,height:innerHeight};
                  }
                  if(ssh){[...document.querySelectorAll('button')].find(b=>b.textContent==='从本地创建').click();await new Promise(r=>setTimeout(r,80));[...document.querySelectorAll('button')].find(b=>b.textContent==='连接远程服务器').click();await new Promise(r=>setTimeout(r,80));}
                  else if(!projects){document.querySelector('.guidance-view').click();await new Promise(r=>setTimeout(r,80));}
                  const dialog=document.querySelector(projects?'.project-manager':ssh?'.ssh-directory':'.project-guide-dialog');
                  const rect=dialog.getBoundingClientRect();
                  const list=dialog.querySelector(projects?'.project-manager-list':ssh?'.ssh-connection-fields':'.settings-body');
                  const footer=dialog.querySelector(projects||ssh?'.dialog-foot':'.settings-footer').getBoundingClientRect();
                  const input=dialog.querySelector('.guidance-input-wrap textarea');
                  return {ok:rect.top>=0&&rect.bottom<=innerHeight+1&&footer.bottom<=innerHeight+1&&(!input||Math.abs(input.getBoundingClientRect().width-input.parentElement.getBoundingClientRect().width)<1),height:innerHeight,scrollable:list.scrollHeight>=list.clientHeight};
                })()`
				code = strings.ReplaceAll(code, "SURFACE", fmt.Sprintf("%q", surface))
				report, err := w.Page().EvalContext(ctx, code)
				if err != nil {
					report = map[string]any{"ok": false, "error": err.Error()}
				}
				name := fmt.Sprintf("%s.%s-%d", path, surface, height)
				_ = writeReport(name+".json", report)
				if png, err := w.CapturePage(); err == nil {
					_ = os.WriteFile(name+".png", png, 0600)
				}
			}
			for _, surface := range []string{"settings-api", "settings-cli", "settings-data", "settings-memory"} {
				code := `(async()=>{
                  const pause=()=>new Promise(r=>setTimeout(r,100));
                  const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
                  const page_ready=()=>document.querySelectorAll('.memory-note-preview').length===6&&!document.querySelector('.memory-settings input[type="number"]').disabled;
                  document.querySelector('[aria-label="关闭远程目录"]')?.click();await pause();
                  document.querySelector('.overlay')?.click();await pause();
                  if(!document.querySelector('.settings-page')) { button('设置').click();await pause(); }
                  const nav=document.querySelector('[aria-label="设置功能菜单"]');
                  const data=SURFACE==='settings-data',memory=SURFACE==='settings-memory';
                  [...nav.querySelectorAll('button')].find(b=>b.textContent===(data?'数据':memory?'全局记忆':'AI 供应商')).click();await pause();
                  if(memory){for(let n=0;n<30&&!page_ready();n++)await pause();}
                  else if(!data){button(SURFACE==='settings-cli'?'本地 CLI':'API 服务').click();await pause();}
                  const page=document.querySelector('.settings-page');const rect=page.getBoundingClientRect();
                  const footer=page.querySelector('.settings-footer').getBoundingClientRect();
                  const body=page.querySelector('.settings-body');
                  const ok=rect.top>=0&&rect.bottom<=innerHeight+1&&footer.bottom<=innerHeight+1&&footer.top>=body.getBoundingClientRect().bottom-1&&nav.querySelectorAll('button').length===7&&!document.querySelector('.overlay')&&page.clientWidth===document.querySelector('.main').clientWidth&&(SURFACE!=='settings-memory'||(page_ready()&&body.scrollWidth<=body.clientWidth+1));
                  return {ok,height:innerHeight,scrollable:body.scrollHeight>body.clientHeight};
                })()`
				code = strings.ReplaceAll(code, "SURFACE", fmt.Sprintf("%q", surface))
				report, err := w.Page().EvalContext(ctx, code)
				if err != nil {
					report = map[string]any{"ok": false, "error": err.Error()}
				}
				name := fmt.Sprintf("%s.%s-%d", path, surface, height)
				_ = writeReport(name+".json", report)
				if png, err := w.CapturePage(); err == nil {
					_ = os.WriteFile(name+".png", png, 0600)
				}
			}
			_, _ = w.Page().EvalContext(ctx, `(async()=>{[...document.querySelectorAll('button')].find(b=>b.textContent==='返回项目菜单').click();await new Promise(r=>setTimeout(r,100));[...document.querySelectorAll('button')].find(b=>b.textContent==='放弃更改')?.click()})()`)
			time.Sleep(100 * time.Millisecond)
			// REQ-188：单独捕获上下文管理页（加入 Git 后的状态栏与卡片布局）。
			for _, surface := range []string{"mods-protocol", "mods-agents", "mods-lab"} {
				code := `(async()=>{
                  const pause=()=>new Promise(r=>setTimeout(r,100));
                  const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
                  if(!document.querySelector('.mods-page')) { button('插件/MOD/AGENT').click();await pause(); }
                  const nav=document.querySelector('[aria-label="插件功能菜单"]');
                  const label=SURFACE==='mods-protocol'?'插件 / MOD 说明':SURFACE==='mods-agents'?'Local Agent':'实验室';
                  [...nav.querySelectorAll('button')].find(b=>b.textContent.startsWith(label)).click();await pause();
                  const page=document.querySelector('.mods-page'),rect=page.getBoundingClientRect();
                  const body=page.querySelector('.local-agent-body, .mod-document'),bodyRect=body.getBoundingClientRect();
                  const viewport=body.clientHeight;
                  const headRect=page.querySelector('header').getBoundingClientRect();
                  const fillsWidth=SURFACE!=='mods-protocol'||Math.abs(bodyRect.width-headRect.width)<2;
                  body.scrollTop=body.scrollHeight;await pause();
                  const reachedEnd=Math.abs(body.scrollHeight-body.clientHeight-body.scrollTop)<2;
                  body.scrollTop=0;
                  return {ok:!document.querySelector('.overlay')&&!page.querySelector('[role="tablist"]')&&rect.top>=0&&rect.bottom<=innerHeight+1&&bodyRect.bottom<=rect.bottom&&bodyRect.top>=page.querySelector('header').getBoundingClientRect().bottom&&page.clientWidth===document.querySelector('.main').clientWidth&&body.scrollWidth<=body.clientWidth+1&&viewport>100&&reachedEnd&&fillsWidth&&nav.querySelector('[aria-current="page"]').textContent.startsWith(label),height:innerHeight,scrollable:body.scrollHeight>viewport,reachedEnd,fillsWidth};
                })()`
				code = strings.ReplaceAll(code, "SURFACE", fmt.Sprintf("%q", surface))
				report, err := w.Page().EvalContext(ctx, code)
				if err != nil {
					report = map[string]any{"ok": false, "error": err.Error()}
				}
				name := fmt.Sprintf("%s.%s-%d", path, surface, height)
				_ = writeReport(name+".json", report)
				if png, err := w.CapturePage(); err == nil {
					_ = os.WriteFile(name+".png", png, 0600)
				}
			}
			_, _ = w.Page().EvalContext(ctx, `[...document.querySelectorAll('button')].find(b=>b.textContent==='返回项目菜单').click()`)
			time.Sleep(100 * time.Millisecond)
			contentCode := `(async()=>{
              const pause=()=>new Promise(r=>setTimeout(r,100));
              const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
              button('上下文管理').click();await pause();await pause();
              const page=document.querySelector('.content-workspace');
              if(!page) return {ok:false,error:'content workspace missing',height:innerHeight};
              const bar=page.querySelector('.context-git-bar');
              const card=page.querySelector('.content-card');
              return {ok:!!bar&&page.scrollWidth===page.clientWidth&&page.getBoundingClientRect().bottom<=innerHeight+1&&(!card||card.scrollWidth<=card.clientWidth+1),height:innerHeight,cards:page.querySelectorAll('.content-card').length,git:(bar&&bar.className)||''};
            })()`
			contentReport, contentErr := w.Page().EvalContext(ctx, contentCode)
			if contentErr != nil {
				contentReport = map[string]any{"ok": false, "error": contentErr.Error()}
			}
			contentName := fmt.Sprintf("%s.content-%d", path, height)
			_ = writeReport(contentName+".json", contentReport)
			if png, err := w.CapturePage(); err == nil {
				_ = os.WriteFile(contentName+".png", png, 0600)
			}
		}
		checkAIWorkspaceLayouts(ctx, w, path, result, native)
	}
	mygo.App.Quit()
}

func checkAIWorkspaceLayouts(ctx context.Context, w *mygo.Window, path string, result any, native *nativeHost) {
	report, ok := result.(map[string]any)
	if !ok || report["error"] != nil {
		_ = writeReport(path, result)
		return
	}
	layouts := map[string]any{}
	for _, size := range [][2]int{{1440, 900}, {1280, 720}, {780, 720}} {
		w.SetSize(size[0], size[1])
		w.Focus()
		time.Sleep(150 * time.Millisecond)
		layout, err := w.Page().EvalContext(ctx, fmt.Sprintf("window.reqflowCheckAIWorkspaceLayout(%t)", size[0] < 860))
		if err != nil {
			layout = map[string]any{"ok": false, "error": err.Error()}
		}
		layouts[fmt.Sprintf("%dx%d", size[0], size[1])] = layout
		if value, ok := layout.(map[string]any); !ok || value["ok"] != true {
			report["ok"] = false
		}
	}
	report["aiWorkspaceLayouts"] = layouts
	windowCheck, err := checkDetachedAIWorkspace(ctx, w, native)
	report["aiWorkspaceWindow"] = windowCheck
	if err != nil {
		report["aiWorkspaceWindow"] = map[string]any{"ok": false, "error": err.Error()}
		report["ok"] = false
	}
	_ = writeReport(path, report)
}

func checkDetachedAIWorkspace(ctx context.Context, main *mygo.Window, native *nativeHost) (any, error) {
	project, err := main.Page().EvalContext(ctx, `(async()=>{
      const workspace=await window.reqflow.getWorkspace();
      const project=workspace.state.projects.find(p=>p.name==='发布终端UI检查');
      if(!project)throw Error('Missing project fixture');
      const result=await window.reqflow.openAIWorkspace(project.id);
      if(!result.ok)throw Error(result.error);
      return project.id;
    })()`)
	if err != nil {
		return nil, err
	}
	id, _ := project.(string)
	currentWindow := func() *mygo.Window {
		var child *mygo.Window
		mygo.RunOnMain(func() { child = native.aiWorkspaces[id] })
		return child
	}
	child := currentWindow()
	if child == nil || child == main {
		return nil, errors.New("AI workbench did not open a separate native window")
	}
	defer func() { _, _ = native.call("ai-workspace.close", []any{id}) }()
	waitForInput := `(async()=>{
      const until=Date.now()+5000;
      while(Date.now()<until){
        const field=document.querySelector('.ai-chat-compose textarea');
        if(field&&!field.readOnly)return field.value;
        await new Promise(r=>setTimeout(r,30));
      }
      throw Error('AI workbench did not restore its session');
    })()`
	ready := func(window *mygo.Window) (any, error) {
		return window.Page().EvalContext(ctx, waitForInput)
	}
	// A newly created WebView may still be navigating to its application page.
	if _, err := ready(child); err != nil {
		return nil, err
	}
	child.Maximize()
	if !child.IsMaximized() {
		return nil, errors.New("AI window could not maximize")
	}
	if _, err := native.call("ai-workspace.open", []any{id}); err != nil || child != currentWindow() || !child.IsMaximized() {
		return nil, errors.New("opening the same project did not preserve the maximized AI window")
	}
	child.Unmaximize()
	if child.IsMaximized() {
		return nil, errors.New("AI window could not restore")
	}
	for _, size := range [][2]int{{1440, 900}, {1280, 720}, {780, 720}} {
		child.SetSize(size[0], size[1])
		time.Sleep(150 * time.Millisecond)
		value, err := child.Page().EvalContext(ctx, fmt.Sprintf(`(()=>{
          const narrow=!!document.querySelector('.ai-workspace-tabs');
          const chat=document.querySelector('.ai-chat');
          const candidates=document.querySelector('.ai-candidate-pane');
          const within=el=>el.getBoundingClientRect().bottom<=innerHeight;
          return narrow===%t && within(chat.querySelector('.ai-send')) && within(candidates.querySelector('.ai-candidate-footer')) &&
            (narrow ? candidates.inert : chat.getBoundingClientRect().right<candidates.getBoundingClientRect().left);
        })()`, size[0] < 860))
		if err != nil || value != true {
			return nil, fmt.Errorf("AI window layout failed at %dx%d: %v", size[0], size[1], err)
		}
	}
	const draft = "原生窗口关闭时保存草稿"
	if _, err := child.Page().EvalContext(ctx, `(()=>{
      const field=document.querySelector('.ai-chat-compose textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'`+draft+`');
      field.dispatchEvent(new Event('input',{bubbles:true}));
    })()`); err != nil {
		return nil, err
	}
	child.Close()
	for deadline := time.Now().Add(5 * time.Second); !child.IsDestroyed(); {
		if time.Now().After(deadline) {
			return nil, errors.New("AI window failed to close independently")
		}
		time.Sleep(30 * time.Millisecond)
	}
	if main.IsDestroyed() {
		return nil, errors.New("closing the AI window also closed the main window")
	}
	if _, err := native.call("ai-workspace.open", []any{id}); err != nil {
		return nil, err
	}
	if reopened := currentWindow(); reopened != nil {
		if input, err := ready(reopened); err == nil && input == draft {
			return map[string]any{"ok": true, "maximized": true, "draftRestored": true}, nil
		}
	}
	return nil, errors.New("AI workbench did not restore the draft saved when closing")
}

func portableExecutable(name string) bool {
	return strings.HasPrefix(strings.ToLower(filepath.Base(name)), "reqflow-portable-")
}
