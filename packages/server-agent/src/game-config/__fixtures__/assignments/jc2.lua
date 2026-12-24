--[[
    Made for OpsCrew's tests, in the shape of Just Cause 2's config.lua.
    Server = { MaxPlayers = 1 }
--]]

Server =
{
    -- The maximum number of players that can be on the server at any given time.
    MaxPlayers                  = 64,
    BindIP                      = "",
    BindPort                    = 7777,
    Name                        = "OpsCrew fixture server",
    Description                 = 'It\'s "ours"',
    Password                    = "{{FAKE:generic-password:jc2}}",
    Announce                    = true,
    IKnowWhatImDoing            = false
}

SyncRate =
{
    Vehicle                     = 75,
    OnFoot                      = 120
}

World =
{
    Time = 0.5,
    TimeStep = 1; -- per second
    Gravity = { 0, -9.81, 0 },
    ["Weather"] = 0,
    Notes = [[
        Time = 3,
    ]],
}
