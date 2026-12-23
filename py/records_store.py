"""
問題記録(生成した問題をJSONファイルとして保存・読み込みする機能)。

このファイルはTkinter(画面表示)に一切依存しない。
ファイルの読み書きだけを行い、エラーはmessageboxを出さずに例外として
そのまま呼び出し元(main.py)に伝える。画面への通知はmain.py側の役目。

【記録形式 v3】
作問条件を「rows」(行の並び)に、1問ごとの情報を「items」に、まとめて持つ(どちらも正本)。
    {
      "format_version":3,
      "display_name":"20261207_101500",
      "created_at":"2026-12-07T10:15:00",
      "rows":[{...作問条件...}, ...], # 条件1つが1行。中身はcondition_rows.pyを参照
      "tags":[],                      # グループ(タグ)
      "items":[                       # 1問ごとの情報(正本)
        {
          "row":0,                    # 何番目の行(rows)の問題か(0から)
          "sub":0,                    # この問題の計算モード(ランダムモードでは抽選の結果)
          "terms":[91854,-238,...],   # 各項(引き算は負の数)
          "answer":148091,            # 答え
          "metrics":{...},            # 繰り上がり回数・マイナス通過回数など(problem_metrics参照)
          "relaxed":[],               # 条件を満たせず妥協した項目(なければ空)
          "playback_time":null,       # 再生時間(秒)。未再生はnull
          "memo":""                   # メモ
        }, ...
      ],
      # ↓Tkinter版の画面(main.py/result_window.py/pdf_export.py)でも開けるように、
      #   rowsとitemsから毎回自動で作り直して書き込む「互換用の写し」。直接編集しない。
      "config":{...},                 # 1行目の条件。桁数は全行の最小と最大、NUMは全行の合計
      "problems":[[項,...,"-----",答え],...],
      "playback_times":[...],
      "memos":[...]
    }

古い記録は、読み込み時にv3へ自動変換する(ファイル自体は、次に更新されたときに書き直される)。
    v2(rowsがなく、条件はconfigの1つだけ)   -> 1行の記録として読む
    旧形式(itemsもなく、problems/playback_times/memosだけ) -> itemsを作ってから、v2と同じように読む
"""

import os
import json
from datetime import datetime

import condition_rows
import problem_metrics


#PATH
BASE_DIR=os.path.dirname(os.path.abspath(__file__))
RECORDS_DIR=os.path.join(BASE_DIR,"records")
os.makedirs(RECORDS_DIR,exist_ok=True)

FORMAT_VERSION=3

#画面側は問題が最低でもこの数だけ並ぶ前提のため、足りない分を""で埋める
#(problem_generator.generate_problems()と同じ決まり)
MIN_PROBLEM_SLOTS=5

SUB_LABELS=condition_rows.MODE_LABELS


#==============================
# 形式の変換
#==============================

def _split_legacy_problem(problem):
    """従来形式の1問 [項,...,区切り線,答え] を、(項のリスト, 答え) に分ける。"""
    terms=[]
    for element in problem:
        if isinstance(element,str):
            break   #区切り線に達したら、そこから先は答え
        terms.append(element)
    answer=problem[-1] if problem and not isinstance(problem[-1],str) else None
    return terms,answer


def _measure_metrics(terms):
    """項のリストから指標を測定する。測定できない異常なデータなら空の辞書にする。"""
    try:
        return problem_metrics.measure_problem(terms)
    except (TypeError,ValueError):
        return {}


def _build_item_from_legacy(problem,playback_time,memo):
    terms,answer=_split_legacy_problem(problem)
    return {
        "terms":terms,
        "answer":answer,
        "metrics":_measure_metrics(terms),
        "relaxed":[],
        "playback_time":playback_time,
        "memo":memo,
    }


def _build_legacy_problem(item,separator):
    return list(item["terms"])+[separator,item["answer"]]


def _digit_max(config):
    return max(config.get("MAX",0),config.get("MIN",0))


def _config_from_rows(rows,items):
    """行の並びから、条件が1つだけの形のconfig(互換用の写し)を作る。
    計算モードが問題によって違うときは、SUBをNone(表示は「?」)にする。"""
    config={key:value for key,value in rows[0].items() if key!="SUBS"}
    modes={item["sub"] for item in items}
    if len(rows)>1:
        config["MIN"]=min(row["MIN"] for row in rows)
        config["MAX"]=max(row["MAX"] for row in rows)
        config["NUM"]=sum(row["NUM"] for row in rows)
    config["SUB"]=modes.pop() if len(modes)==1 else None
    return config


def _build_legacy_views(record):
    """rowsとitemsから、Tkinter版の画面が使う config / problems / playback_times / memos を作り直す。"""
    rows=record["rows"]
    items=record["items"]
    record["config"]=_config_from_rows(rows,items)
    problems=[_build_legacy_problem(item,"-"*(_digit_max(rows[item["row"]])+2)) for item in items]
    playback_times=[item["playback_time"] for item in items]
    memos=[item["memo"] for item in items]

    #問題数が少ないときの空き枠(従来と同じ""埋め)
    for _ in range(MIN_PROBLEM_SLOTS-len(problems)):
        problems.append("")

    record["problems"]=problems
    record["playback_times"]=playback_times
    record["memos"]=memos


def _upgrade_record(record):
    """古い形式の記録を、v3(rowsとitemsを持つ形式)に変換して返す。すでにv3なら何もしない。"""
    if not isinstance(record.get("items"),list):
        _add_items(record)
    if not isinstance(record.get("rows"),list) or not record["rows"]:
        #v2まで: 条件は1つだけなので、1行の記録にする
        config=dict(record.get("config",{}))
        record["rows"]=[config]
        for item in record["items"]:
            item["row"]=0
            item["sub"]=config.get("SUB")
        record["format_version"]=FORMAT_VERSION
    return record


def _add_items(record):
    """旧形式の記録(problems/playback_times/memosだけ)に、itemsを作って足す。
    足りない情報は次のように補う:
      指標 -> 項から測り直す / 妥協情報 -> なし /
      再生時間・メモ -> 旧形式の配列から引き継ぐ。"""
    legacy_problems=record.get("problems",[])
    playback_times=record.get("playback_times")
    memos=record.get("memos")
    if not isinstance(playback_times,list):
        playback_times=[]
    if not isinstance(memos,list):
        memos=[]

    items=[]
    for index,problem in enumerate(legacy_problems):
        if problem=="" or not isinstance(problem,list):
            continue   #空き枠(""埋め)は項目にしない
        playback_time=playback_times[index] if index<len(playback_times) else None
        memo=memos[index] if index<len(memos) else ""
        items.append(_build_item_from_legacy(problem,playback_time,memo))

    #さらに古い形式(記録全体で1つだけのmemo)は、捨てずに記録全体のメモとして残す
    old_whole_memo=record.pop("memo",None)
    if isinstance(old_whole_memo,str) and old_whole_memo:
        record["note"]=old_whole_memo

    record["items"]=items
    record.setdefault("tags",[])


#==============================
# ファイルの読み書き(内部用)
#==============================

def _read_record(filepath):
    """記録ファイルを読み、v3形式にそろえて返す。失敗した場合は例外がそのまま送出される。"""
    with open(filepath,"r",encoding="utf-8") as f:
        record=json.load(f)
    return _upgrade_record(record)


def _write_record(filepath,record):
    """記録をファイルへ書く。互換用の写しを作り直してから書き込む。
    書き込み途中で失敗しても元のファイルが壊れないよう、
    一時ファイルに書いてから置き換える。"""
    _build_legacy_views(record)
    temp_path=filepath+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        json.dump(record,f,ensure_ascii=False,indent=2)
    os.replace(temp_path,filepath)


def _unused_record_path(base_name):
    """records/内で、まだ使われていないファイルのパスを返す。
    同じ名前のファイルがあれば、_2、_3…を付けて重ならないようにする
    (同じ秒に2回生成したときや、記録を読み込んだときに、既存の記録を上書きしないため)。"""
    filepath=os.path.join(RECORDS_DIR,f"{base_name}.json")
    suffix=2
    while os.path.exists(filepath):
        filepath=os.path.join(RECORDS_DIR,f"{base_name}_{suffix}.json")
        suffix+=1
    return filepath


#==============================
# 公開API
#==============================

def save_record(rows,details,display_name="",tags=()):
    """1回の生成結果をJSONファイルとして保存し、保存先のパスを返す。
    保存に失敗した場合はOSErrorがそのまま送出される。

    rows: 作問条件の行の並び
    details: condition_rows.generate_rows(rows)の結果
    display_name: 記録の名前。空なら作った日時にする(ファイル名は、名前を付けてもいつも日時)

    再生時間・メモは、空の状態で保存し、あとから
    update_playback_time / update_memoで書き足していく。"""
    now=datetime.now()
    ts=now.strftime("%Y%m%d_%H%M%S")
    filepath=_unused_record_path(ts)

    items=[
        {
            "row":detail["row"],
            "sub":detail["sub"],
            "terms":list(detail["terms"]),
            "answer":detail["total"],
            "metrics":detail["metrics"],
            "relaxed":list(detail["relaxed"]),
            "playback_time":None,
            "memo":"",
        }
        for detail in details
    ]
    record={
        "format_version":FORMAT_VERSION,
        "display_name":display_name.strip() or ts,
        "created_at":now.isoformat(timespec="seconds"),
        "rows":rows,
        "tags":parse_tags(tags),
        "items":items,
    }
    _write_record(filepath,record)
    return filepath


def import_record(record,preferred_name):
    """ほかの場所から持ってきた記録(辞書)を、records/に新しいファイルとして保存し、
    保存先のパスを返す。古い形式ならv3に変換してから保存する。
    preferred_nameはファイル名の候補(拡張子なし)。同じ名前があれば_2などを付ける。
    記録として読めない形ならValueErrorを送出する。"""
    if not isinstance(record,dict) or not isinstance(record.get("config"),dict):
        raise ValueError("記録の形式ではありません(作問条件がありません)")
    record=_upgrade_record(record)
    if not record["items"]:
        raise ValueError("問題が1つも入っていません")

    safe_name="".join(ch for ch in preferred_name if ch.isalnum() or ch in "_-") or "imported"
    filepath=_unused_record_path(safe_name)
    _write_record(filepath,record)
    return filepath


def _average(values):
    """Noneを除いた平均。1つも無ければNone。"""
    real_values=[v for v in values if v is not None]
    if not real_values:
        return None
    return sum(real_values)/len(real_values)


#既定から変えた作問条件を短く書くときの言葉(describe_conditions()で使う)
CARRY_LEVEL_LABELS={"low":"少","mid":"中","high":"多"}
#負になる引き算の大きさ。既定("digits")のときは書かない
CROSSING_DEPTH_LABELS={"any":"負の大きさ制限なし","digits":"負は桁の差1まで","shallow":"ぎりぎり負"}


def describe_conditions(config):
    """作問条件のうち、既定から変えたものだけを短い文字にする(何も変えていなければ空文字)。
    既定値はproblem_generator.DEFAULT_CONFIG_VALUESと同じ。モードによって使われない条件は書かない
    (ランダムモードの行では、抽選するモードのどれかで使うものを書く)。
    例: "引き算30% 繰上:多 正→負2回以上" """
    modes=condition_rows.modes_of(config)
    parts=[]
    if 0 in modes or -1 in modes:
        ratio=config.get("NEGATIVE_RATIO")
        if ratio is not None:
            parts.append(f"引き算{ratio}%")
        else:
            auto_low=config.get("AUTO_NEGATIVE_RATIO_MIN",20)
            auto_high=config.get("AUTO_NEGATIVE_RATIO_MAX",40)
            if (auto_low,auto_high)!=(20,40):
                parts.append(f"引き算{auto_low}~{auto_high}%")
        run=config.get("MAX_CONSECUTIVE_NEGATIVES")
        if run not in (None,2):
            parts.append(f"引き算連続{run}口まで")
        if config.get("ALLOW_NEGATIVE_LAST"):
            parts.append("末尾引き算可")
    if -1 in modes:
        if config.get("ALLOW_NEGATIVE_FIRST"):
            parts.append("先頭引き算可")
        low=config.get("CROSSINGS_MIN")
        high=config.get("CROSSINGS_MAX")
        if (low is not None and low!=1) or high is not None:
            low=1 if low is None else low
            if high is None:
                parts.append(f"正→負{low}回以上")
            elif high==low:
                parts.append(f"正→負{low}回")
            else:
                parts.append(f"正→負{low}~{high}回")
        depth=config.get("CROSSING_DEPTH")
        if depth in CROSSING_DEPTH_LABELS:
            parts.append(CROSSING_DEPTH_LABELS[depth])
        #12月20日より前の記録にはこの項目がない(当時は伸ばしてよかった)が、既定と同じに見える
        if config.get("COMPLEMENT_EXTENSION")=="allow":
            parts.append("補数の伸ばしあり")
        sign=config.get("FINAL_SIGN")
        if sign in ("positive","negative"):
            parts.append("答え正" if sign=="positive" else "答え負")
    level=config.get("CARRY_LEVEL")
    if level in CARRY_LEVEL_LABELS:
        parts.append(f"繰上:{CARRY_LEVEL_LABELS[level]}")
    for label,shortest,longest in (("連続",config.get("SEQ_MIN"),config.get("SEQ_MAX")),
                                   ("一括",config.get("BURST_MIN"),config.get("BURST_MAX"))):
        if longest is not None and longest<2:
            parts.append(f"{label}なし")
        elif shortest is not None and longest is not None:
            parts.append(f"{label}最長{shortest}桁" if shortest==longest else f"{label}最長{shortest}~{longest}桁")
        elif shortest is not None:
            parts.append(f"{label}最長{shortest}桁以上")
        elif longest is not None:
            parts.append(f"{label}最長{longest}桁以下")
    if config.get("DIGIT_COVERAGE")=="ends":
        parts.append("桁:最小と最大のみ保証")
    if config.get("LEADING_DIGIT_BY_LENGTH") is False:
        parts.append("先頭数字:同桁の重複可")
    if config.get("LEADING_DIGIT_AVOID_PREVIOUS") is False:
        parts.append("先頭数字:直前との重複可")
    if config.get("CROSS_TERM_DIGIT_RULE") is False:
        parts.append("項またぎの並び制限なし")
    if config.get("SAME_DIGIT_MODE")=="loose":
        parts.append("同じ数字:できるだけ")
    cap=config.get("SAME_DIGIT_CAP")
    if cap is not None:
        parts.append(f"同じ数字{cap}回まで")
    elif config.get("SAME_DIGIT_MARGIN") not in (None,3):
        parts.append(f"同じ数字の余裕{config['SAME_DIGIT_MARGIN']}")
    if config.get("ALLOW_RELAXED") is False:
        parts.append("妥協なし")
    seconds=config.get("TIME_LIMIT_SECONDS")
    if seconds not in (None,3,3.0):
        parts.append(f"制限{seconds:g}秒")
    return " ".join(parts)


def _row_columns(row):
    """条件1行を、一覧で縦にそろえて並べる文字のリストにする
    (例 ["4桁","7桁","10口","5問","加減算 引き算50%"])"""
    conditions=describe_conditions(row)
    mode_text=condition_rows.mode_text(row)
    return [
        f"{row.get('MIN','?')}桁",f"{row.get('MAX','?')}桁",
        f"{row.get('UNIT','?')}口",f"{row.get('NUM','?')}問",
        f"{mode_text} {conditions}" if conditions else mode_text,
    ]


def _summary_row(row):
    """絞り込みに使う、条件1行ぶんの値"""
    return {"digit_min":row.get("MIN"),"digit_max":row.get("MAX"),
            "unit":row.get("UNIT"),"modes":condition_rows.modes_of(row)}


def _build_summary(filepath,record):
    """記録1件から、一覧表示・検索に使う軽い要約情報を作る
    (問題の本体は含めない)。古い形式の記録も、v3に変換した上で要約する。"""
    record=_upgrade_record(record)
    rows=record["rows"]
    items=record["items"]
    row_texts=[" ".join(_row_columns(row)) for row in rows]
    total=sum(row.get("NUM") or 0 for row in rows)
    columns=_row_columns(rows[0])
    if len(rows)>1:
        columns[-1]+=f" 他{len(rows)-1}条件 計{total}問"

    metrics_list=[problem_metrics.current_metrics(item) for item in items]
    created_at=record.get("created_at")
    return {
        "filepath":filepath,
        "record_id":os.path.basename(filepath),
        "display_name":str(record.get("display_name") or os.path.basename(filepath)),
        "created_at":created_at if isinstance(created_at,str) else "",   #文字でないものが混ざると並べ替えられない
        "columns":columns,
        "summary":" ".join(columns),
        "rows_text":" ".join(row_texts),   #文字での検索用(2行目以降の条件でも見つかるように)
        "tags":list(record.get("tags",[])),
        "rows":[_summary_row(row) for row in rows],
        "num":total,
        "memo_text":" ".join(item["memo"] for item in items if item["memo"]),
        "played_count":sum(1 for item in items if item["playback_time"] is not None),
        "relaxed_count":sum(1 for item in items if item["relaxed"]),
        "carry_average":_average([m.get("carry_borrow_total") for m in metrics_list]),
        #連続・一括は、記録の中でいちばん長いもの
        "longest_seq":max((m.get("longest_seq",0) for m in metrics_list),default=None),
        "longest_burst":max((m.get("longest_burst",0) for m in metrics_list),default=None),
        "crossings_average":_average([m.get("negative_crossings") for m in metrics_list]),
    }


#一覧の更新のたびに全ファイルを読み直さないための記憶(検索欄の入力ごとに呼ばれるため)。
#ファイルの更新日時・大きさが変わっていなければ、前回の要約をそのまま使う。
_SUMMARY_CACHE={}


def load_records():
    """records/内のJSONを新しい順に読み込み、一覧表示・検索用の要約情報を返す。
    壊れたファイルがあっても、そのファイルだけスキップして続行する。"""
    records=[]
    if not os.path.isdir(RECORDS_DIR):
        return records

    existing_paths=set()
    for filename in os.listdir(RECORDS_DIR):
        if not filename.endswith(".json"):
            continue
        filepath=os.path.join(RECORDS_DIR,filename)
        existing_paths.add(filepath)
        try:
            stat=os.stat(filepath)
            file_stamp=(stat.st_mtime_ns,stat.st_size)
            cached=_SUMMARY_CACHE.get(filepath)
            if cached is not None and cached[0]==file_stamp:
                records.append(cached[1])
                continue
            with open(filepath,"r",encoding="utf-8") as f:
                record=json.load(f)
            summary=_build_summary(filepath,record)
        except Exception:
            continue   #どんな壊れ方でも、その1件だけを飛ばす(1件のために一覧全体が開かなくなるのを防ぐ)
        _SUMMARY_CACHE[filepath]=(file_stamp,summary)
        records.append(summary)

    #削除されたファイルの記憶を捨てる
    for cached_path in list(_SUMMARY_CACHE):
        if cached_path not in existing_paths:
            del _SUMMARY_CACHE[cached_path]

    records.sort(key=lambda r:r["created_at"],reverse=True)
    return records


def parse_tags(tags_text):
    """「算数,9月、宿題」のような入力文字列を、重複・空白を除いたタグのリストにする
    (区切りは半角/全角のカンマ・読点)。すでにリストなら整形だけ行う。"""
    if isinstance(tags_text,str):
        for separator in ("、","，"):
            tags_text=tags_text.replace(separator,",")
        raw_tags=tags_text.split(",")
    else:
        raw_tags=list(tags_text)

    tags=[]
    for raw_tag in raw_tags:
        tag=str(raw_tag).strip()
        if tag and tag not in tags:
            tags.append(tag)
    return tags


def item_to_legacy_problem(item,config):
    """1問(item)を、従来形式 [項,...,区切り線,答え] に直す
    (お気に入りの問題を、従来の画面・PDF出力でそのまま使うため)。"""
    return _build_legacy_problem(item,"-"*(_digit_max(config)+2))


def item_config(record,item):
    """記録の中の1問だけを取り出したときの作問条件(その問題の行の条件と、実際の計算モード)。"""
    return condition_rows.config_for_problem(record["rows"][item["row"]],item["sub"])


def load_full_record(filepath):
    """記録1件をまるごと読み込む(古い形式ならv3へ変換して返す)。正本はrowsとitems。
    失敗した場合は例外がそのまま送出される。"""
    return _read_record(filepath)


def update_name_and_tags(filepath,name,tags):
    """記録の表示名とタグを、渡されたもので置き換える(ファイル名は変えない)。
    名前が空ならValueError、書き込みに失敗した場合はOSErrorが送出される。"""
    if not name.strip():
        raise ValueError("名前を入力してください")
    record=_read_record(filepath)
    record["display_name"]=name.strip()
    record["tags"]=parse_tags(tags)
    _write_record(filepath,record)


def delete_record(filepath):
    """記録ファイルを削除する。失敗した場合はOSErrorがそのまま送出される。"""
    os.remove(filepath)


def restore_record(filepath,text):
    """削除した記録を、元のファイル名・元の中身(text)のまま戻す(「元に戻す」用)。

    同じ名前の記録があるかはos.listdir()で調べ、書き込みは一時ファイル経由にする。
    ブラウザの中のPython(Pyodide)では、一度でも書き換えた(os.replaceした)ファイルを消すと、
    フォルダの一覧からは消えるのに、os.path.exists()はTrueのままになる。そのまま
    open(filepath,"w")で書くと一覧に出ない場所へ書かれ、記録が戻らない。"""
    if os.path.basename(filepath) in os.listdir(RECORDS_DIR):
        raise ValueError("同じ名前の記録がすでにあります")
    temp_path=filepath+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        f.write(text)
    os.replace(temp_path,filepath)


def update_playback_time(filepath,problem_index,seconds):
    """記録内の特定の問題(problem_index番目)に、再生にかかった秒数を記録する。
    古い形式の記録を開いた場合も、ここで初めて書き込まれた時点でv3に書き直される。
    失敗した場合はOSErrorがそのまま送出される。"""
    record=_read_record(filepath)
    items=record["items"]
    if 0<=problem_index<len(items):
        items[problem_index]["playback_time"]=seconds
    _write_record(filepath,record)


def update_memo(filepath,problem_index,memo_text):
    """記録内の特定の問題(problem_index番目)のメモを更新する。
    古い形式の記録を開いた場合も、ここで初めて書き込まれた時点でv3に書き直される。
    失敗した場合はOSErrorがそのまま送出される。"""
    record=_read_record(filepath)
    items=record["items"]
    if 0<=problem_index<len(items):
        items[problem_index]["memo"]=memo_text
    _write_record(filepath,record)
