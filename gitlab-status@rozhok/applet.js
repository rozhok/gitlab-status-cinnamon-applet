const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Lang = imports.lang;
const Mainloop = imports.mainloop;
const PopupMenu = imports.ui.popupMenu;
const St = imports.gi.St;
const Soup = imports.gi.Soup;
const Settings = imports.ui.settings;
const Util = imports.misc.util;
const ByteArray = imports.byteArray;
const Gio = imports.gi.Gio;

// Configuration variables
const API_URL = "https://gitlab.com/api/v4";
const UPDATE_INTERVAL = 60; // Update interval in seconds
const RECENT_DAYS = 2; // Number of days to consider a pipeline recent

// Pipeline status constants
const STATUS = {
  RUNNING: "running",
  FAILED: "failed",
  SUCCESS: "success",
  UNKNOWN: "unknown"
};

// Colors based on status
const COLORS = {
  [STATUS.RUNNING]: global.userdatadir + "/applets/gitlab-status@rozhok/icons/blue.svg",
  [STATUS.FAILED]: global.userdatadir + "/applets/gitlab-status@rozhok/icons/red.svg",
  [STATUS.SUCCESS]: global.userdatadir + "/applets/gitlab-status@rozhok/icons/green.svg",
  [STATUS.UNKNOWN]: global.userdatadir + "/applets/gitlab-status@rozhok/icons/gray.svg"
};

function GitLabStatusApplet(orientation, panel_height, instance_id) {
  this._init(orientation, panel_height, instance_id);
}

GitLabStatusApplet.prototype = {
  __proto__: Applet.IconApplet.prototype,

  _init: function (orientation, panel_height, instance_id) {
    Applet.IconApplet.prototype._init.call(this, orientation, panel_height, instance_id);

    this.settings = new Settings.AppletSettings(this, "gitlab-status@rozhok", instance_id);
    this.settings.bind("gitlab-token", "gitlab_token", this._onSettingsChanged);
    this.settings.bind("gitlab-url", "gitlab_url", this._onSettingsChanged);
    this.settings.bind("update-interval", "update_interval", this._onSettingsChanged);

    // Initialize default values if settings are empty
    this.gitlab_token = this.gitlab_token || null;
    this.gitlab_url = this.gitlab_url || API_URL;
    this.update_interval = this.update_interval || UPDATE_INTERVAL;

    // Initialize Soup session
    this.httpSession = new Soup.Session();
    this.httpSession.timeout = 30;

    this.set_applet_tooltip(_("GitLab Pipeline Status"));
    this.set_applet_icon_path(COLORS[STATUS.UNKNOWN]);

    // Initialize menu
    this.menuManager = new PopupMenu.PopupMenuManager(this);
    this.menu = new Applet.AppletPopupMenu(this, orientation);
    this.menu.box.style = "min-width: 20em;";
    this.menuManager.addMenu(this.menu);

    // Items container
    this._pipelinesSection = new PopupMenu.PopupMenuSection();
    this.menu.addMenuItem(this._pipelinesSection);

    // Start the periodic update
    this._timeout = Mainloop.timeout_add_seconds(this.update_interval, Lang.bind(this, this._refreshStatus));

    // Initial refresh
    this._refreshStatus();
  },

  _onSettingsChanged: function () {
    // Update timer if interval changed
    if (this._timeout) {
      Mainloop.source_remove(this._timeout);
      this._timeout = Mainloop.timeout_add_seconds(this.update_interval, Lang.bind(this, this._refreshStatus));
    }

    this._refreshStatus();
  },

  _refreshStatus: function () {
    if (this.gitlab_token == null) {
      return;
    }
    this._getProjects();

    return true;
  },

  _getProjects: function () {
    // Only fetch recently active projects, to stay under GitLab's rate limit
    let activeSince = new Date();
    activeSince.setDate(activeSince.getDate() - RECENT_DAYS);

    let projectsUrl = this.gitlab_url + "/projects?membership=true&per_page=100&last_activity_after=" + activeSince.toISOString();
    this._makeRequest(projectsUrl, (data, error) => {
      if (error) {
        this._updateUi([], STATUS.UNKNOWN, error.message);
        return;
      }
      this._getProjectPipelines(data);
    });
  },

  // Calls callback(data, null) on success or callback(null, {status, message}) on failure.
  // status is the HTTP status code, or 0 if there was no usable response.
  _makeRequest: function (url, callback) {
    try {
      let req = Soup.Message.new("GET", url);
      req.request_headers.append("PRIVATE-TOKEN", this.gitlab_token);

      this.httpSession.send_and_read_async(req, Soup.MessagePriority.NORMAL, null, (session, res) => {
        let data = null;
        let error = null;

        try {
          const bytes = session.send_and_read_finish(res);
          const status = req.status_code;

          if (status < 200 || status >= 300) {
            error = { status: status, message: this._describeHttpError(status) };
          } else {
            data = JSON.parse(ByteArray.toString(bytes.get_data()));
          }
        } catch (e) {
          global.logError("GitLab Pipeline Status: Error reading response from " + url + ": " + e);
          error = { status: 0, message: _("Could not read a response from GitLab") };
        }

        callback(data, error);
      });
    } catch (e) {
      global.logError("GitLab Pipeline Status: Error making request to " + url + ": " + e);
      callback(null, { status: 0, message: _("Could not send a request to GitLab") });
    }
  },

  _describeHttpError: function (status) {
    switch (status) {
      case 401:
        return _("GitLab token is expired or invalid");
      case 403:
        return _("GitLab denied access (the token needs the read_api scope)");
      case 429:
        return _("GitLab rate limit exceeded");
      default:
        return _("GitLab returned HTTP error") + " " + status;
    }
  },

  _getProjectPipelines: function (projects) {
    let overallStatus = STATUS.UNKNOWN;
    let projectPipelines = [];

    if (!projects || projects.length === 0) {
      this._updateUi(projectPipelines, overallStatus);
      return;
    }

    let completedRequests = 0;
    let requestError = null;
    let totalRequests = projects.length;
    let oneWeekAgoDate = new Date();
    oneWeekAgoDate.setDate(new Date().getDate() - RECENT_DAYS);

    for (let i = 0; i < projects.length; i++) {
      let project = projects[i];
      let pipelines_url = this.gitlab_url + "/projects/" + project.id + "/pipelines?created_after=" + oneWeekAgoDate.toISOString();

      this._makeRequest(pipelines_url, (pipelines, error) => {
        completedRequests++;

        // 403 is expected for projects whose pipelines this user can't view
        if (error && error.status !== 403) {
          requestError = error.message;
        }

        if (pipelines && pipelines.length > 0) {
          // Get the most recent pipeline
          let pipeline = pipelines[0];

          projectPipelines.push({
            project_name: project.name_with_namespace,
            status: pipeline.status,
            url: pipeline.web_url,
            ref: pipeline.ref,
          });

          // Update overall status
          if (pipeline.status === STATUS.RUNNING) {
            overallStatus = STATUS.RUNNING;
          } else if (pipeline.status === STATUS.FAILED && overallStatus !== STATUS.RUNNING) {
            overallStatus = STATUS.FAILED;
          } else if (pipeline.status === STATUS.SUCCESS &&
            overallStatus !== STATUS.RUNNING &&
            overallStatus !== STATUS.FAILED) {
            overallStatus = STATUS.SUCCESS;
          }
        }

        // If this is the last response, update the UI
        if (completedRequests === totalRequests) {
          this._updateUi(projectPipelines, overallStatus, requestError);
        }
      });
    }
  },

  _updateUi: function (projectPipelines, overallStatus, errorMessage) {
    // Clear existing menu items
    this._pipelinesSection.removeAll();
    this.set_applet_icon_path(COLORS[overallStatus]);
    this.set_applet_tooltip(errorMessage || _("GitLab Pipeline Status"));

    if (errorMessage) {
      this._pipelinesSection.addMenuItem(new PopupMenu.PopupMenuItem(errorMessage));
    }

    if (projectPipelines.length === 0) {
      if (errorMessage) {
        return;
      }
      let item = new PopupMenu.PopupMenuItem(_("No recent pipelines found"));
      this._pipelinesSection.addMenuItem(item);
      return;
    }

    // Add menu items for each pipeline
    for (let i = 0; i < projectPipelines.length; i++) {
      let pipeline = projectPipelines[i];

      let item = new PopupMenu.PopupBaseMenuItem();

      let icon = new St.Icon({
        gicon: Gio.icon_new_for_string(COLORS[pipeline.status] || COLORS[STATUS.UNKNOWN]),
        icon_size: 16,
      });
      item.addActor(icon, { span: 0 });

      // Project name with branch
      let label = new St.Label({
        text: pipeline.project_name + " (" + pipeline.ref + ")"
      });
      item.addActor(label);

      // Left click (or Enter) opens the pipeline, right click copies its URL
      item.connect("activate", function (_item, event) {
        if (event && event.type() === Clutter.EventType.BUTTON_RELEASE &&
          event.get_button() === Clutter.BUTTON_SECONDARY) {
          St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, pipeline.url);
          return;
        }
        Util.spawnCommandLine("xdg-open " + pipeline.url);
      });

      this._pipelinesSection.addMenuItem(item);
    }
  },

  on_applet_clicked: function () {
    this.menu.toggle();
  },

  on_applet_removed_from_panel: function () {
    if (this._timeout) {
      Mainloop.source_remove(this._timeout);
      this._timeout = null;
    }
  }
};

function main(metadata, orientation, panel_height, instance_id) {
  return new GitLabStatusApplet(orientation, panel_height, instance_id);
}